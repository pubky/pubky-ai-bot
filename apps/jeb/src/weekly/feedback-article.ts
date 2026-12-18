import { postAppUrl, profileAppUrl } from "../links.js";
import type { Store } from "../db.js";
import { postIdentityKey, tryParsePostUri, type PostView } from "../types.js";
import { log } from "../log.js";
import { authorExcluded, listCorrectionsSinceSafe, listUnincludedFeedbackSinceSafe } from "./store.js";
import type { WeeklyQueryable } from "./store.js";
import { feedbackItemInWindow, isUnusableContent } from "./content.js";
import type { FeedbackItem, FeedbackKind } from "./types.js";
import { formatWeekOfDate } from "./week-key.js";

const KIND_HEADINGS: Array<{ kind: FeedbackKind | "tagged"; title: string }> = [
  { kind: "advice", title: "Advice" },
  { kind: "complaint", title: "Complaints" },
  { kind: "feature_request", title: "Feature requests" },
  { kind: "bug_report", title: "Bugs" },
  { kind: "praise", title: "Praise" },
  { kind: "tagged", title: "Tagged questions and feedback" },
];

const KIND_ALSO_LABEL: Record<FeedbackKind, string> = {
  advice: "advice",
  complaint: "complaint",
  feature_request: "feature request",
  bug_report: "bug",
  praise: "praise",
};

/** First listed kind wins; remaining kinds are noted inline. */
export function primaryFeedbackKind(kinds: readonly FeedbackKind[]): FeedbackKind | null {
  for (const heading of KIND_HEADINGS) {
    if (heading.kind === "tagged") continue;
    if (kinds.includes(heading.kind)) return heading.kind;
  }
  return null;
}

function feedbackPostKey(uri: string): string {
  return tryParsePostUri(uri) ? postIdentityKey(uri) : uri;
}

export function sundayFeedbackPostKeys(
  items: readonly Pick<FeedbackItem, "post_uri" | "kinds" | "included_in_post_uri">[],
): Set<string> {
  return new Set(
    items
      .filter((i) => (i.kinds.length > 0 || i.included_in_post_uri !== null) && tryParsePostUri(i.post_uri))
      .map((i) => postIdentityKey(i.post_uri)),
  );
}

export interface FeedbackArticle {
  title: string;
  body: string;
  itemIds: number[];
}

function itemLine(item: FeedbackItem, appUrl: string, alsoKinds: FeedbackKind[] = []): string {
  const also = alsoKinds.length ? ` *(also: ${alsoKinds.map((k) => KIND_ALSO_LABEL[k]).join(", ")})*` : "";
  const post = tryParsePostUri(item.post_uri);
  if (!post) {
    log.warn({ feedback_id: item.id }, "omitting invalid stored feedback link");
    return `- “${item.quote}”${also}`;
  }
  const { author, postId } = post;
  const authorLink = profileAppUrl(author, appUrl);
  const postLink = postAppUrl(author, postId, appUrl);
  return `- “${item.quote}” — [pk:${author.slice(0, 8)}](${authorLink}) · [post](${postLink})${also}`;
}

export function renderFeedbackArticle(opts: {
  weekKey: string;
  items: FeedbackItem[];
  corrections: Array<{ reply_uri: string; reason: string }>;
  appUrl: string;
}): FeedbackArticle {
  const title = `Community feedback, week of ${formatWeekOfDate(opts.weekKey)}`;
  const intro =
    "Public notes people left for Jeb this week — advice, complaints, requests, bugs, praise, and tagged questions. Quotes are excerpts, not verdicts.";
  const sections: string[] = [intro, ""];
  const used = new Set<number>();
  for (const heading of KIND_HEADINGS) {
    const rows =
      heading.kind === "tagged"
        ? opts.items.filter((i) => i.source === "tag" && i.kinds.length === 0 && !used.has(i.id))
        : opts.items.filter((i) => !used.has(i.id) && primaryFeedbackKind(i.kinds) === heading.kind);
    if (rows.length === 0) continue;
    sections.push(`## ${heading.title}`, "");
    for (const item of rows) {
      const primary = heading.kind === "tagged" ? null : heading.kind;
      const also = primary ? item.kinds.filter((k) => k !== primary) : [];
      sections.push(itemLine(item, opts.appUrl, also));
      used.add(item.id);
    }
    sections.push("");
  }
  if (opts.corrections.length > 0) {
    sections.push("## What Jeb changed this week", "");
    for (const c of opts.corrections) {
      const post = tryParsePostUri(c.reply_uri);
      if (post) sections.push(`- ${c.reason} ([reply](${postAppUrl(post.author, post.postId, opts.appUrl)}))`);
      else {
        log.warn("omitting invalid stored correction link");
        sections.push(`- ${c.reason}`);
      }
    }
    sections.push("");
  }
  return { title, body: sections.join("\n").trim() + "\n", itemIds: [...used] };
}

export async function refreshQuotedItems(
  items: FeedbackItem[],
  fetchPost: (uri: string) => Promise<PostView | null>,
): Promise<FeedbackItem[]> {
  const kept: FeedbackItem[] = [];
  for (const item of items) {
    if (!tryParsePostUri(item.post_uri)) {
      kept.push(item);
      continue;
    }
    try {
      const view = await fetchPost(item.post_uri);
      if (!view) continue;
      if (isUnusableContent(view.details.content)) continue;
      kept.push(item);
    } catch {
      // Best-effort: a transport error must not drop a still-valid stored quote.
      kept.push(item);
    }
  }
  return kept;
}

export async function buildFeedbackArticle(
  db: WeeklyQueryable,
  opts: {
    weekKey: string;
    since: Date;
    until: Date;
    appUrl: string;
    extra?: FeedbackItem[];
    botPk?: string;
    store?: Pick<Store, "pool">;
    blocklist?: ReadonlySet<string>;
    fetchPost?: (uri: string) => Promise<PostView | null>;
  },
): Promise<FeedbackArticle | null> {
  const fromDb = await listUnincludedFeedbackSinceSafe(db, opts.since, opts.until);
  const seen = new Set(fromDb.map((i) => feedbackPostKey(i.post_uri)));
  const items: FeedbackItem[] = [];
  const sinceMs = opts.since.getTime();
  const untilMs = opts.until.getTime();
  const excluded = async (author: string) =>
    opts.store?.pool ? authorExcluded(opts.store.pool, author, opts.blocklist).catch(() => false) : false;
  for (const row of fromDb) {
    if (await excluded(row.author_pk)) continue;
    if (feedbackItemInWindow(row, sinceMs, untilMs, opts.botPk)) items.push(row);
  }
  for (const extra of opts.extra ?? []) {
    const key = feedbackPostKey(extra.post_uri);
    if (seen.has(key)) continue;
    if (await excluded(extra.author_pk)) continue;
    if (!feedbackItemInWindow(extra, sinceMs, untilMs, opts.botPk)) continue;
    seen.add(key);
    items.push(extra);
  }
  const live = opts.fetchPost ? await refreshQuotedItems(items, opts.fetchPost) : items;
  if (live.length === 0) return null;
  const corrections = await listCorrectionsSinceSafe(db, opts.since);
  return renderFeedbackArticle({
    weekKey: opts.weekKey,
    items: live,
    corrections,
    appUrl: opts.appUrl,
  });
}
