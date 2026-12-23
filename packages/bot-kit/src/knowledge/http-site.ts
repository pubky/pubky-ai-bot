import { log } from "../log.js";
import { BodyTooLargeError, readResponseBodyCapped, readResponseBodyPrefix } from "./bounded-body.js";
import { BINARY_EXTENSIONS, globToRegExp } from "./glob.js";
import { extractHref, htmlToText } from "./html.js";
import { parseRobotsTxt, pathAllowedByRobots, type RobotsRules } from "./robots.js";
import { httpLocationProblem } from "./manifest.js";
import { pageUrl } from "./page-url.js";
import type { SourceEntry } from "./types.js";

export const HTTP_SITE_TIMEOUT_MS = 30_000;
export const HTTP_SITE_MAX_BYTES = 2 * 1024 * 1024;
/** RFC 9309 asks crawlers to parse at least 500 KiB. */
export const HTTP_SITE_ROBOTS_MAX_BYTES = 512 * 1024;
export const HTTP_SITE_DEFAULT_MAX_PAGES = 60;
export const HTTP_SITE_MAX_REDIRECTS = 5;
/** A longer address is not a page. It is data or a signed link. */
const MAX_LINK_LENGTH = 2_048;
/** Different links that one crawl reads. A site with more is incomplete, so nothing is removed because of it. */
const MAX_READS = 1_000;
export const HTTP_SITE_UA = "jeb-knowledge-ingest/1.0";

export interface SitePage {
  path: string;
  url: string;
  text: string;
  /** ETag or Last-Modified, or null when the server sent neither. */
  version: string | null;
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

/**
 * Sites whose apex and `www` names count as one site. Listed by name, because
 * removing `www.` from any host turns `www.app` into the single label `app`
 * and `www.github.io` into the public suffix `github.io`.
 */
const WWW_ALIAS_SITES = ["bitkit.to", "pubky.app", "pubky.org", "synonym.to"];

/**
 * The same host, or the apex and `www` names of a listed site over the same
 * protocol and port. A robots.txt redirect is followed only this far, so a
 * crawled site cannot point the ingester at an internal or unrelated host.
 */
function sameSite(a: URL, b: URL): boolean {
  if (sameHost(a, b)) return true;
  if (a.protocol !== b.protocol || a.port !== b.port) return false;
  return WWW_ALIAS_SITES.some((site) =>
    [a, b].every(({ hostname }) => hostname === site || hostname === `www.${site}`),
  );
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    url: URL,
  ) {
    super(`http ${status} ${pageUrl(url).href}`);
  }
}

class CrossHostRedirectError extends Error {}

/** A redirect without a valid Location header, or more than `HTTP_SITE_MAX_REDIRECTS` hops. */
class BrokenRedirectError extends Error {}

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
  /**
   * `anyHost` also follows a redirect between the apex and `www` names of a
   * listed site (see `sameSite`), and `prefix` keeps the first `maxBytes` (up
   * to the last full line) instead of refusing a larger body. robots.txt uses
   * both.
   */
  opts: { timeoutMs: number; maxBytes: number; anyHost?: boolean; prefix?: boolean },
  hop = 0,
): Promise<{ url: URL; text: string; contentType: string; etag: string | null; lastMod: string | null }> {
  if (hop > HTTP_SITE_MAX_REDIRECTS) throw new BrokenRedirectError(`http-site too many redirects ${pageUrl(url).href}`);
  const res = await fetch(url, {
    headers: { "user-agent": HTTP_SITE_UA },
    redirect: "manual",
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) throw new BrokenRedirectError(`http-site redirect without location ${pageUrl(url).href}`);
    let next: URL;
    try {
      next = new URL(loc, url);
    } catch {
      throw new BrokenRedirectError(`http-site redirect with an invalid location ${pageUrl(url).href}`);
    }
    // Neither message quotes the target, which can be a signed URL.
    if (!sameHost(next, origin) && !(opts.anyHost && sameSite(next, origin))) {
      throw new CrossHostRedirectError(`http-site redirect to another host refused ${pageUrl(url).href}`);
    }
    // fetch refuses such a URL with an error that quotes it.
    if (next.username || next.password || next.href.length > MAX_LINK_LENGTH) {
      throw new BrokenRedirectError(`http-site redirect that cannot be followed ${pageUrl(url).href}`);
    }
    return fetchBounded(next, origin, opts, hop + 1);
  }
  if (!res.ok) throw new HttpStatusError(res.status, url);
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  let text: string;
  if (opts.prefix) {
    const { buf, truncated } = await readResponseBodyPrefix(res, opts.maxBytes);
    const read = buf.toString("utf8");
    text = (truncated ? read.slice(0, read.lastIndexOf("\n") + 1) : read).replaceAll("\0", "");
  } else {
    text = (await readResponseBodyCapped(res, opts.maxBytes)).toString("utf8").replaceAll("\0", "");
  }
  return {
    url,
    text,
    contentType,
    etag: res.headers.get("etag"),
    lastMod: res.headers.get("last-modified"),
  };
}

/**
 * RFC 9309: a 4xx robots.txt, or one behind more than five redirects, is
 * unavailable and allows everything. A file over the cap is parsed up to the
 * cap. Redirects are followed on the same host, or between the apex and `www`
 * names of a listed site over the same protocol and port. Any other redirect
 * is not followed, to keep the ingester off internal hosts, and allows
 * everything as a missing file would. A robots.txt that cannot be reached (5xx, timeout,
 * network error) allows nothing, so it throws.
 */
async function loadRobots(origin: URL, timeoutMs: number): Promise<RobotsRules> {
  try {
    const robotsUrl = new URL("/robots.txt", origin);
    const res = await fetchBounded(robotsUrl, origin, {
      timeoutMs,
      maxBytes: HTTP_SITE_ROBOTS_MAX_BYTES,
      anyHost: true,
      prefix: true,
    });
    return parseRobotsTxt(res.text, HTTP_SITE_UA);
  } catch (e) {
    const unavailable =
      (e instanceof HttpStatusError && e.status >= 400 && e.status < 500) ||
      e instanceof BrokenRedirectError ||
      e instanceof CrossHostRedirectError;
    if (unavailable) return { disallow: [], allow: [] };
    throw e;
  }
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
  const problem = httpLocationProblem("http-site", entry.location);
  if (problem) throw new Error(`http-site location ${problem}`);
  const origin = new URL(entry.location);
  const unknown = new Set<string>();
  const unavailable = (url: URL, reason: string) => {
    const page = pageUrl(url);
    log.warn({ source: entry.id, url: page.href, reason }, "site page unavailable");
    if (!unknown.has(page.pathname)) opts?.onUnavailable?.(page.pathname);
    unknown.add(page.pathname);
  };
  let robots: RobotsRules;
  try {
    robots = await loadRobots(origin, timeoutMs);
  } catch (e) {
    unavailable(new URL("/robots.txt", origin), e instanceof Error ? e.message : String(e));
    return [];
  }
  // Every link is read as it is written, but a page is known by its address. When several links lead to one page, the
  // smallest gives its text, so the order of the links on a site does not matter.
  const known = new Set<string>();
  const unread: Array<{ link: URL; path: string }> = [];
  let tooMany = false;
  const add = (link: URL) => {
    if (known.has(link.href)) return;
    if (!allowPath(link.pathname, allow) || !pathAllowedByRobots(link.pathname, robots)) return;
    // A linked asset is never a page, so its failure says nothing about the site's pages.
    if (BINARY_EXTENSIONS.has(link.pathname.slice(link.pathname.lastIndexOf(".")).toLowerCase())) return;
    tooMany = known.size >= MAX_READS;
    if (tooMany) return;
    known.add(link.href);
    unread.push({ link, path: pageUrl(link).pathname });
  };
  add(origin);
  /** The smallest link of each page that was read, and what it returned. No page when it was unavailable. */
  const results = new Map<string, { link: string; page: SitePage | null }>();
  const pages = () => [...results.values()].flatMap(({ page }) => page ?? []);
  while (pages().length < maxPages && unread.length > 0) {
    // New pages first, because the other links must not take their place under `max_pages`.
    const { path } = unread.find((candidate) => !results.has(candidate.path)) ?? unread[0]!;
    // More links to a known page only lead to links that would not be added.
    if (tooMany && results.has(path)) break;
    const same = unread.filter((candidate) => candidate.path === path);
    const chosen = same.reduce((a, b) => (b.link.href < a.link.href ? b : a));
    unread.splice(unread.indexOf(chosen), 1);
    const next = chosen.link;
    const settle = (page: SitePage | null) => {
      const smaller = results.get(path);
      if (!smaller || next.href < smaller.link) results.set(path, { link: next.href, page });
    };
    let fetched;
    try {
      fetched = await fetchBounded(next, origin, { timeoutMs, maxBytes });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (isFinalAnswer(e)) log.info({ source: entry.id, url: pageUrl(next).href, reason }, "skipping site page");
      else {
        unavailable(next, reason);
        settle(null);
      }
      continue;
    }
    const ct = fetched.contentType;
    if (ct && ct !== "text/html" && ct !== "application/xhtml+xml") continue;
    const text = htmlToText(fetched.text);
    if (!text) continue;
    settle({ path, url: pageUrl(fetched.url).href, text, version: fetched.etag ?? fetched.lastMod });
    if (tooMany) continue;
    for (const href of extractHref(fetched.text, fetched.url)) {
      href.hash = "";
      if (href.username || href.password || !sameHost(href, origin) || href.href.length > MAX_LINK_LENGTH) continue;
      add(href);
    }
  }
  if (tooMany && pages().length < maxPages) unavailable(origin, "too many links to read them all");
  // Every other page is found through the start page, and a source is retired in the manifest.
  if (pages().length === 0 && unknown.size === 0) unavailable(origin, "start page returned no document");
  return pages();
}
