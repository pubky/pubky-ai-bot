import { log } from "../log.js";
import { BodyTooLargeError, readResponseBodyCapped, readResponseBodyPrefix } from "./bounded-body.js";
import { BINARY_EXTENSIONS, globToRegExp } from "./glob.js";
import { extractHref, htmlToText } from "./html.js";
import { parseRobotsTxt, pathAllowedByRobots, type RobotsRules } from "./robots.js";
import { httpLocationProblem } from "./manifest.js";
import type { SourceEntry } from "./types.js";
import { carriesCredentials, urlSecrecy } from "./url-credentials.js";

export const HTTP_SITE_TIMEOUT_MS = 30_000;
export const HTTP_SITE_MAX_BYTES = 2 * 1024 * 1024;
/** RFC 9309 asks crawlers to parse at least 500 KiB. */
export const HTTP_SITE_ROBOTS_MAX_BYTES = 512 * 1024;
export const HTTP_SITE_DEFAULT_MAX_PAGES = 60;
export const HTTP_SITE_MAX_REDIRECTS = 5;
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
    super(`http ${status} ${url.href}`);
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
  if (hop > HTTP_SITE_MAX_REDIRECTS) throw new BrokenRedirectError(`http-site too many redirects ${url.href}`);
  const res = await fetch(url, {
    headers: { "user-agent": HTTP_SITE_UA },
    redirect: "manual",
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) throw new BrokenRedirectError(`http-site redirect without location ${url.href}`);
    let next: URL;
    try {
      next = new URL(loc, url);
    } catch {
      throw new BrokenRedirectError(`http-site redirect with an invalid location ${url.href}`);
    }
    // Neither message quotes the target, which can be a signed URL.
    if (!sameHost(next, origin) && !(opts.anyHost && sameSite(next, origin))) {
      throw new CrossHostRedirectError(`http-site redirect to another host refused ${url.href}`);
    }
    if (carriesCredentials(next)) throw new BrokenRedirectError(`http-site redirect with credentials ${url.href}`);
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
  const problem = httpLocationProblem("http-site", entry.location);
  if (problem) throw new Error(`http-site location ${problem}`);
  const origin = new URL(entry.location);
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
  /** Paths of links that may carry a token. They are not read, so what they lead to is unknown. */
  const unclear = new Set<string>();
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
      version: fetched.etag ?? fetched.lastMod,
    });
    for (const href of extractHref(fetched.text, fetched.url)) {
      href.hash = "";
      // Such a link would be logged when it fails and cited when it works.
      const secrecy = urlSecrecy(href);
      if (secrecy === "secret") continue;
      if (!sameHost(href, origin)) continue;
      const p = canonicalPath(href);
      if (!allowPath(p, allow)) continue;
      if (!pathAllowedByRobots(p, robots)) continue;
      if (secrecy === "unclear") {
        // Up to a path parameter, encoded or not, because that can be the secret.
        const page = p.split(/;|%3b/i, 1)[0] || "/";
        if (!BINARY_EXTENSIONS.has(page.slice(page.lastIndexOf(".")).toLowerCase())) unclear.add(page);
        continue;
      }
      const k = `${href.origin}${p}${href.search}`;
      if (!seen.has(k)) queue.push(href);
    }
  }
  // A value that looks generated proves nothing, so pages keep their index: these, and any that only they lead to.
  if (unclear.size > 0) {
    const paths = [...unclear];
    unknown += paths.length;
    log.warn({ source: entry.id, count: paths.length, paths: paths.slice(0, 5) }, "links may carry a token, not read");
    for (const path of paths) opts?.onUnavailable?.(path);
  }
  // Every other page is found through the start page, and a source is retired in the manifest.
  if (pages.length === 0 && unknown === 0) unavailable(origin, "start page returned no document");
  return pages;
}
