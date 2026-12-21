import { log } from "../log.js";
import { BodyTooLargeError, readResponseBodyCapped } from "./bounded-body.js";
import { BINARY_EXTENSIONS, globToRegExp } from "./glob.js";
import { extractHref, htmlToText } from "./html.js";
import { parseRobotsTxt, pathAllowedByRobots, type RobotsRules } from "./robots.js";
import type { SourceEntry } from "./types.js";

export const HTTP_SITE_TIMEOUT_MS = 30_000;
export const HTTP_SITE_MAX_BYTES = 2 * 1024 * 1024;
export const HTTP_SITE_ROBOTS_MAX_BYTES = 64 * 1024;
export const HTTP_SITE_DEFAULT_MAX_PAGES = 60;
export const HTTP_SITE_MAX_REDIRECTS = 5;
export const HTTP_SITE_UA = "jeb-knowledge-ingest/1.0";

export interface SitePage {
  path: string;
  url: string;
  text: string;
  version: string;
}

function allowPath(pathname: string, globs: string[]): boolean {
  if (globs.length === 0) return true;
  return globs.some((g) => {
    const re = globToRegExp(g.endsWith("*") && !g.endsWith("**") ? `${g.replace(/\*$/, "")}**` : g);
    return re.test(pathname);
  });
}

function sameHost(a: URL, b: URL): boolean {
  return a.host === b.host && (a.protocol === "http:" || a.protocol === "https:") && a.protocol === b.protocol;
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    url: URL,
  ) {
    super(`http ${status} ${url.href}`);
  }
}

class CrossHostRedirectError extends Error {}

/**
 * True when the server gave a final answer that a retry would repeat: the page
 * is gone, lives on another host or is over the byte cap. Any other failure
 * (5xx, 403, 429, timeout, network error) may clear on a later run.
 */
function isFinalAnswer(error: unknown): boolean {
  if (error instanceof HttpStatusError) return error.status === 404 || error.status === 410;
  return error instanceof CrossHostRedirectError || error instanceof BodyTooLargeError;
}

async function fetchBounded(
  url: URL,
  origin: URL,
  opts: { timeoutMs: number; maxBytes: number },
  hop = 0,
): Promise<{ url: URL; text: string; contentType: string; etag: string | null; lastMod: string | null }> {
  if (hop > HTTP_SITE_MAX_REDIRECTS) throw new Error(`http-site too many redirects ${url.href}`);
  const res = await fetch(url, {
    headers: { "user-agent": HTTP_SITE_UA },
    redirect: "manual",
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) throw new Error(`http-site redirect without location ${url.href}`);
    const next = new URL(loc, url);
    if (!sameHost(next, origin)) {
      throw new CrossHostRedirectError(`http-site cross-host redirect refused ${next.href}`);
    }
    return fetchBounded(next, origin, opts, hop + 1);
  }
  if (!res.ok) throw new HttpStatusError(res.status, url);
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const buf = await readResponseBodyCapped(res, opts.maxBytes);
  const text = buf.toString("utf8").replaceAll("\0", "");
  return {
    url,
    text,
    contentType,
    etag: res.headers.get("etag"),
    lastMod: res.headers.get("last-modified"),
  };
}

/** RFC 9309: a 4xx answer allows everything. An unreachable robots.txt allows nothing, so it throws. */
async function loadRobots(origin: URL, timeoutMs: number): Promise<RobotsRules> {
  try {
    const robotsUrl = new URL("/robots.txt", origin);
    const res = await fetchBounded(robotsUrl, origin, { timeoutMs, maxBytes: HTTP_SITE_ROBOTS_MAX_BYTES });
    return parseRobotsTxt(res.text, HTTP_SITE_UA);
  } catch (e) {
    if (e instanceof HttpStatusError && e.status >= 400 && e.status < 500) return { disallow: [], allow: [] };
    throw e;
  }
}

function canonicalPath(u: URL): string {
  return u.pathname === "" ? "/" : u.pathname;
}

/**
 * Returns the pages that were read. `onUnavailable` receives every path whose
 * state is unknown after this crawl. Such a page may also be the only link to
 * others, so a caller must not treat pages missing from the result as removed
 * unless `onUnavailable` was never called.
 */
export async function crawlHttpSite(
  entry: SourceEntry,
  opts?: { timeoutMs?: number; maxBytes?: number; onUnavailable?: (path: string) => void },
): Promise<SitePage[]> {
  const timeoutMs = opts?.timeoutMs ?? HTTP_SITE_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? HTTP_SITE_MAX_BYTES;
  const maxPages = entry.max_pages ?? HTTP_SITE_DEFAULT_MAX_PAGES;
  const allow = entry.allow_paths ?? [];
  const origin = new URL(entry.location);
  if (origin.protocol !== "http:" && origin.protocol !== "https:") {
    throw new Error(`http-site invalid location ${entry.location}`);
  }
  let unknown = 0;
  const unavailable = (url: URL, reason: string) => {
    unknown += 1;
    log.warn({ source: entry.id, url: url.href, reason }, "site page unavailable");
    opts?.onUnavailable?.(canonicalPath(url));
  };
  let robots: RobotsRules;
  try {
    robots = await loadRobots(origin, timeoutMs);
  } catch (e) {
    unavailable(new URL("/robots.txt", origin), e instanceof Error ? e.message : String(e));
    return [];
  }
  const queue: URL[] = [origin];
  const seen = new Set<string>();
  const pages: SitePage[] = [];
  while (queue.length && pages.length < maxPages) {
    const next = queue.shift();
    if (!next) break;
    next.hash = "";
    if (!sameHost(next, origin)) continue;
    const path = canonicalPath(next);
    if (!allowPath(path, allow)) continue;
    if (!pathAllowedByRobots(path, robots)) continue;
    // A linked asset is never a page, so its failure says nothing about the site's pages.
    if (BINARY_EXTENSIONS.has(path.slice(path.lastIndexOf(".")).toLowerCase())) continue;
    const key = `${next.origin}${path}${next.search}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let fetched;
    try {
      fetched = await fetchBounded(next, origin, { timeoutMs, maxBytes });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (isFinalAnswer(e)) log.info({ source: entry.id, url: next.href, reason }, "skipping site page");
      else unavailable(next, reason);
      continue;
    }
    const ct = fetched.contentType;
    if (ct && ct !== "text/html" && ct !== "application/xhtml+xml") continue;
    const text = htmlToText(fetched.text);
    if (!text) continue;
    pages.push({
      path,
      url: fetched.url.href,
      text,
      version: fetched.etag ?? fetched.lastMod ?? new Date().toISOString(),
    });
    for (const href of extractHref(fetched.text, fetched.url)) {
      href.hash = "";
      if (!sameHost(href, origin)) continue;
      const p = canonicalPath(href);
      if (!allowPath(p, allow)) continue;
      if (!pathAllowedByRobots(p, robots)) continue;
      const k = `${href.origin}${p}${href.search}`;
      if (!seen.has(k)) queue.push(href);
    }
  }
  // Every other page is found through the start page, and a source is retired in the manifest.
  if (pages.length === 0 && unknown === 0) unavailable(origin, "start page returned no document");
  return pages;
}
