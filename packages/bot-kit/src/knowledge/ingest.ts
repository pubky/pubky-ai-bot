import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { InjectionDetector } from "../security/injection-detector.js";
import { log } from "../log.js";
import { chunkFile, documentIndexHashInput, documentTitle } from "./chunker.js";
import { assertDimension, type Embedder } from "./embed.js";
import { evaluateGate as defaultEvaluateGate, logRefusal, type EvaluateGate, type RefusalRule } from "./gate.js";
import { BINARY_EXTENSIONS, maySelectBelow, selectedByGlobs } from "./glob.js";
import { BodyTooLargeError, readResponseBodyCapped } from "./bounded-body.js";
import { crawlHttpSite } from "./http-site.js";
import { httpLocationProblem, sourceProblem } from "./manifest.js";
import { isPlainAddress } from "./plain-address.js";
import { loadCollectionDocuments } from "./pubky-collection.js";
import { KnowledgeStore } from "./store.js";
import type { Chunk, IngestMetrics, SourceEntry } from "./types.js";

const execFileAsync = promisify(execFile);

type GitEnvironment = { PATH?: string; HOME?: string };

/** Minimal env for git children. Never inherit the caller's credentials (D3). */
export function gitChildEnv(env?: GitEnvironment): NodeJS.ProcessEnv {
  return {
    PATH: env?.PATH ?? "/usr/bin:/bin:/usr/local/bin",
    HOME: env?.HOME ?? os.homedir(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

function gitExecOpts(timeout: number, env?: GitEnvironment) {
  return { timeout, maxBuffer: 8 * 1024 * 1024, env: gitChildEnv(env) };
}

/** F-09: bounds for HTTP knowledge sources (hostile or broken endpoints). */
export const HTTP_SOURCE_MAX_BYTES = 2 * 1024 * 1024;
export const HTTP_SOURCE_TIMEOUT_MS = 30_000;

export const GIT_SOURCE_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;
export const GIT_CLONE_TIMEOUT_MS = 60_000;
export const GIT_CLONE_MAX_BYTES = 200 * 1024 * 1024;

const HTTP_SOURCE_CONTENT_TYPE = /^(text\/|application\/(json|markdown|xml|x-yaml|yaml|javascript|typescript|x-sh))/;

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function withPathPrefix(rel: string, content: string): string {
  const leaf = rel.replaceAll("\\", "/").split("/").pop() ?? rel;
  if (content.startsWith(leaf) || content.includes(rel)) return content;
  return `${leaf}\n${content}`;
}

async function embedChunks(embedder: Embedder, chunks: readonly Chunk[]): Promise<number[][]> {
  if (!chunks.length) return [];
  const embeddings = await embedder.embed(chunks.map((c) => c.content));
  if (embeddings.length !== chunks.length) {
    throw new Error(`embedding count mismatch: expected ${chunks.length}, got ${embeddings.length}`);
  }
  return embeddings;
}

/** Lists every file under `root`. `onUnreadable` receives each directory that could not be read. */
async function walkDir(root: string, onUnreadable?: (dir: string, error: unknown) => void): Promise<string[]> {
  const out: string[] = [];
  async function rec(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true, encoding: "utf8" });
    } catch (error) {
      onUnreadable?.(dir, error);
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith("._")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === ".git" || e.name === "node_modules" || e.name === "target" || e.name === "dist") continue;
        await rec(full);
      } else if (e.isFile()) {
        out.push(full);
      }
    }
  }
  await rec(root);
  return out;
}

async function dirSizeBytes(root: string): Promise<number> {
  let total = 0;
  async function rec(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await rec(full);
      else if (e.isFile()) {
        const st = await fs.stat(full);
        total += st.size;
      }
    }
  }
  await rec(root);
  return total;
}

async function gitHead(dir: string, env?: GitEnvironment): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "rev-parse", "HEAD"],
      gitExecOpts(GIT_CLONE_TIMEOUT_MS, env),
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function citeUrl(entry: SourceEntry, relPath: string): string | null {
  if (entry.kind === "http") return entry.location;
  if (entry.kind === "http-site") return relPath;
  if (entry.cite_base) return `${entry.cite_base.replace(/\/$/, "")}/${relPath.replaceAll("\\", "/")}`;
  return null;
}

function validateGitLocation({ id, location }: SourceEntry): string {
  const url = location.replace(/\.git$/, "").replace(/\/$/, "");
  if (!GIT_SOURCE_URL.test(url)) {
    // Not quoted: a rejected location is often one that carries a token.
    throw new Error(`git source ${id} location must be https://github.com/owner/repo`);
  }
  return url;
}

function sparsePaths(include: string[]): string[] {
  const paths = new Set<string>();
  for (const g of include) {
    const cleaned = g.replace(/^\.\//, "");
    if (cleaned === "**/*.md" || cleaned === "*.md") {
      paths.add("**/*.md");
      continue;
    }
    const noGlob = cleaned.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
    if (noGlob && !noGlob.includes("*")) paths.add(noGlob);
    else paths.add(cleaned);
  }
  return [...paths];
}

export async function cloneGitSource(entry: SourceEntry, env?: GitEnvironment): Promise<{ dir: string; sha: string }> {
  const url = validateGitLocation(entry);
  const ref = entry.ref?.trim();
  if (!ref) throw new Error(`git source ${entry.id} missing ref`);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jeb-git-"));
  const args = ["clone", "--depth", "1", "--branch", ref, "--filter=blob:none", "--sparse", "--", url, dir];
  try {
    await execFileAsync("git", args, gitExecOpts(GIT_CLONE_TIMEOUT_MS, env));
    const sparse = sparsePaths(entry.include);
    if (sparse.length) {
      await execFileAsync(
        "git",
        ["-C", dir, "sparse-checkout", "set", "--no-cone", ...sparse],
        gitExecOpts(GIT_CLONE_TIMEOUT_MS, env),
      );
    }
    const size = await dirSizeBytes(dir);
    if (size > GIT_CLONE_MAX_BYTES) {
      throw new Error(`git clone exceeds ${GIT_CLONE_MAX_BYTES} bytes (${size}) for ${entry.id}`);
    }
    const sha = await gitHead(dir, env);
    if (!sha) throw new Error(`git clone produced no HEAD for ${entry.id}`);
    return { dir, sha };
  } catch (e) {
    await fs.rm(dir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Files of a source that its globs select. The listing is incomplete once
 * `onUnreadable` was called, so a file missing under that directory (relative
 * to the source, empty for its root) must not be treated as removed.
 */
export async function listSourceFiles(
  entry: SourceEntry,
  opts?: { onUnreadable?: (relDir: string, error: unknown) => void },
): Promise<Array<{ path: string; rel: string }>> {
  if (entry.kind === "http") {
    return [{ path: entry.location, rel: entry.location }];
  }
  const files = await walkDir(entry.location, (dir, error) =>
    opts?.onUnreadable?.(path.relative(entry.location, dir), error),
  );
  const picked: Array<{ path: string; rel: string }> = [];
  for (const full of files) {
    const rel = path.relative(entry.location, full);
    if (selectedByGlobs(rel, entry.include, entry.exclude)) {
      if (BINARY_EXTENSIONS.has(path.extname(full).toLowerCase())) continue;
      picked.push({ path: full, rel });
    }
  }
  return picked;
}

/** A read that may succeed on a later run: 5xx, 408, 429, a timeout or a network error. */
export class SourceUnavailableError extends Error {}

function unreachable(filePath: string, error: unknown): SourceUnavailableError {
  const reason = error instanceof Error ? error.message : String(error);
  return new SourceUnavailableError(`http source unreachable ${filePath}: ${reason}`, { cause: error });
}

export async function readSourceFile(
  entry: SourceEntry,
  filePath: string,
  opts?: { timeoutMs?: number; maxBytes?: number; gitSha?: string | null; gitEnv?: GitEnvironment },
): Promise<{ text: string; version: string | null }> {
  if (entry.kind === "http") {
    const timeoutMs = opts?.timeoutMs ?? HTTP_SOURCE_TIMEOUT_MS;
    const maxBytes = opts?.maxBytes ?? HTTP_SOURCE_MAX_BYTES;
    // A bad location is a manifest error, not an outage, so it fails before the fetch.
    const problem = httpLocationProblem(entry.kind, filePath);
    if (problem) throw new Error(`http source location ${problem}`);
    const url = new URL(filePath);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { "user-agent": "jeb-knowledge-ingest/1.0" },
        // Refused below, so a redirect is not mistaken for a network error.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw unreachable(filePath, e);
    }
    if (res.status >= 300 && res.status < 400) throw new Error(`http source redirect refused ${filePath}`);
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      throw new SourceUnavailableError(`http ${res.status} ${filePath}`);
    }
    if (!res.ok) throw new Error(`http ${res.status} ${filePath}`);
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType && !HTTP_SOURCE_CONTENT_TYPE.test(contentType)) {
      throw new Error(`http source content-type rejected: ${contentType}`);
    }
    let body: Buffer;
    try {
      body = await readResponseBodyCapped(res, maxBytes);
    } catch (e) {
      if (e instanceof BodyTooLargeError) throw e;
      throw unreachable(filePath, e);
    }
    const text = body.toString("utf8").replaceAll("\0", "");
    const etag = res.headers.get("etag");
    const lastMod = res.headers.get("last-modified");
    return { text, version: etag ?? lastMod };
  }
  const raw = await fs.readFile(filePath, "utf8");
  const text = raw.replaceAll("\0", "");
  const version = opts && "gitSha" in opts ? (opts.gitSha ?? null) : await gitHead(entry.location, opts?.gitEnv);
  return { text, version };
}

/**
 * An HTTP answer without ETag or Last-Modified carries no version. New content
 * is stamped with the time it was read; an unchanged document keeps its stored
 * version. Other kinds store their version, including null, as given.
 */
function versionToStore(kind: SourceEntry["kind"], version: string | null, stored: string | null): string | null {
  if (version !== null || (kind !== "http" && kind !== "http-site")) return version;
  return stored ?? new Date().toISOString();
}

async function localPathExists(location: string): Promise<boolean> {
  try {
    await fs.stat(location);
    return true;
  } catch {
    return false;
  }
}

type IngestOptions = {
  full: boolean;
  metrics: IngestMetrics;
  gate?: EvaluateGate;
  gitEnv?: GitEnvironment;
  skipLocal?: boolean;
  collection?: { maxItems?: number; nexusUrl?: string; appUrl?: string };
};

/** Counts, logs and stores one refusal. The caller removes the content. */
async function recordRefusal(
  store: KnowledgeStore,
  opts: IngestOptions,
  sourceId: string,
  docPath: string,
  rule: RefusalRule,
): Promise<void> {
  opts.metrics.refused += 1;
  opts.metrics.refusedByRule[rule] = (opts.metrics.refusedByRule[rule] ?? 0) + 1;
  logRefusal(docPath, rule);
  await store.recordRefusal(sourceId, docPath, rule);
}

/**
 * Indexed documents that were not read keep their copy, unless the gate now
 * refuses their path. Returns the stored paths to remove.
 */
async function refusedUnreadPaths(
  store: KnowledgeStore,
  opts: IngestOptions,
  catalog: SourceEntry,
  unread: (stored: string) => boolean,
  gatePath: (stored: string) => string = (stored) => stored,
): Promise<string[]> {
  const evaluate = opts.gate ?? defaultEvaluateGate;
  const refused: string[] = [];
  for (const stored of await store.listDocumentPaths(catalog.id)) {
    if (!unread(stored)) continue;
    const pathGate = evaluate(gatePath(stored), null, catalog.confidentiality);
    if (pathGate.ok || !pathGate.rule) continue;
    await recordRefusal(store, opts, catalog.id, gatePath(stored), pathGate.rule);
    refused.push(stored);
  }
  return refused;
}

export async function ingestSource(
  store: KnowledgeStore,
  entry: SourceEntry,
  embedder: Embedder,
  opts: IngestOptions,
): Promise<void> {
  // Checked before anything stores, records or logs a URL of the source.
  const problem = sourceProblem(entry);
  if (problem) throw new Error(`knowledge source ${entry.id} ${problem}`);
  try {
    await ingestValidSource(store, entry, embedder, opts);
  } finally {
    await store.refreshChunkAddresses(entry.id);
  }
}

/**
 * Earlier versions stored addresses with a query or a parameter, which can
 * carry a token. This does not wait for a successful read. A document keeps its
 * text and is cited by its path. When the path itself is not plain, it goes.
 */
async function cleanAddresses(store: KnowledgeStore, { id, location }: SourceEntry): Promise<number> {
  const remove: string[] = [];
  for (const path of await store.listDocumentPaths(id)) {
    // A page of a site is stored by its path, a single document by its address.
    const address = path.startsWith("/") ? new URL(location).origin + path : path;
    const stored = await store.getDocumentState(id, path);
    if (!isPlainAddress(address)) remove.push(path);
    else if (stored?.sourceUrl && !isPlainAddress(stored.sourceUrl)) {
      await store.refreshDocument({ sourceId: id, path, sourceUrl: address, version: stored.version });
    }
  }
  return store.deleteDocuments(id, remove);
}

async function ingestValidSource(
  store: KnowledgeStore,
  entry: SourceEntry,
  embedder: Embedder,
  opts: IngestOptions,
): Promise<void> {
  // An explicit manifest revocation also applies to previously indexed chunks.
  // Leave the last successful index intact when a public source is unavailable.
  if (entry.enabled === false || entry.confidentiality === "excluded") {
    opts.metrics.deleted += await store.deleteSource(entry.id);
  }
  if (entry.enabled === false) {
    log.warn({ source: entry.id }, "skipping disabled knowledge source");
    return;
  }
  if (entry.confidentiality !== "public") {
    // The location of such a source is not validated, so name the source instead.
    await recordRefusal(store, opts, entry.id, entry.id, "confidentiality-excluded");
    return;
  }

  if (entry.kind === "local" && opts.skipLocal) {
    log.warn({ source: entry.id }, "skipping local knowledge source (JEB_SOURCES_SKIP_LOCAL)");
    opts.metrics.skippedMissingLocal += 1;
    return;
  }
  if (entry.kind === "local" && !(await localPathExists(entry.location))) {
    // The location is not quoted: it can be a URL with a token under the wrong kind.
    log.warn({ source: entry.id }, "skipping missing local knowledge source");
    opts.metrics.skippedMissingLocal += 1;
    return;
  }

  if (entry.kind === "http" || entry.kind === "http-site") opts.metrics.deleted += await cleanAddresses(store, entry);

  if (entry.kind === "pubky-collection") {
    const unavailable: string[] = [];
    const items = await loadCollectionDocuments(entry, {
      ...opts.collection,
      onUnavailable: (path) => unavailable.push(path),
    });
    await ingestPreparedDocs(
      store,
      entry,
      embedder,
      opts,
      items.map((d) => ({
        rel: d.path,
        text: d.text,
        version: d.version,
        sourceUrl: d.sourceUrl,
        extraMeta: { title: d.title, author: d.author },
      })),
      unavailable,
    );
    return;
  }
  if (entry.kind === "http-site") {
    const unavailable: string[] = [];
    const pages = await crawlHttpSite(entry, { onUnavailable: (path) => unavailable.push(path) });
    await ingestPreparedDocs(
      store,
      entry,
      embedder,
      opts,
      pages.map((p) => ({
        rel: p.path,
        text: p.text,
        version: p.version,
        sourceUrl: p.url,
        extraMeta: {},
      })),
      unavailable,
      // A page that failed may be the only link to others, so the missing set is unknown.
      unavailable.length === 0,
    );
    return;
  }

  let gitClone: { dir: string; sha: string } | null = null;
  let workEntry = entry;
  try {
    if (entry.kind === "git") {
      gitClone = await cloneGitSource(entry, opts.gitEnv);
      workEntry = { ...entry, location: gitClone.dir };
    }
    await ingestResolvedSource(store, entry, workEntry, embedder, opts, gitClone?.sha ?? null);
  } finally {
    if (gitClone) await fs.rm(gitClone.dir, { recursive: true, force: true });
  }
}

interface PreparedDoc {
  rel: string;
  text: string;
  version: string | null;
  sourceUrl: string | null;
  extraMeta: Record<string, unknown>;
}

async function ingestPreparedDocs(
  store: KnowledgeStore,
  catalog: SourceEntry,
  embedder: Embedder,
  opts: IngestOptions,
  docs: PreparedDoc[],
  unavailable: readonly string[] = [],
  pruneMissing = true,
): Promise<void> {
  assertDimension(null, embedder.dim, embedder.modelId);
  const injectionDetector = new InjectionDetector();
  const evaluate = opts.gate ?? defaultEvaluateGate;
  await store.upsertSource(catalog, embedder.modelId, embedder.dim);
  opts.metrics.sources += 1;
  opts.metrics.unavailable += unavailable.length;
  const kept = [...unavailable];
  const refused: string[] = [];
  for (const doc of docs) {
    const pathGate = evaluate(doc.rel, null, catalog.confidentiality);
    if (!pathGate.ok && pathGate.rule) {
      await recordRefusal(store, opts, catalog.id, doc.rel, pathGate.rule);
      refused.push(doc.rel);
      continue;
    }
    const contentGate = evaluate(doc.rel, doc.text, catalog.confidentiality);
    if (!contentGate.ok && contentGate.rule) {
      await recordRefusal(store, opts, catalog.id, doc.rel, contentGate.rule);
      refused.push(doc.rel);
      continue;
    }
    const hash = contentHash(documentIndexHashInput(doc.rel, doc.text, embedder.modelId));
    kept.push(doc.rel);
    const stored = await store.getDocumentState(catalog.id, doc.rel);
    if (!opts.full && stored?.contentHash === hash) {
      const version = versionToStore(catalog.kind, doc.version, stored.version);
      if (stored.sourceUrl !== doc.sourceUrl || stored.version !== version) {
        await store.refreshDocument({ sourceId: catalog.id, path: doc.rel, sourceUrl: doc.sourceUrl, version });
      }
      opts.metrics.skippedUnchanged += 1;
      continue;
    }
    const version = versionToStore(catalog.kind, doc.version, null);
    const titleHint = typeof doc.extraMeta.title === "string" ? doc.extraMeta.title : documentTitle(doc.rel, doc.text);
    const chunks = chunkFile(`${titleHint}.md`, doc.text).map((c) => ({
      ...c,
      content: withPathPrefix(doc.rel, c.content),
    }));
    const embeddings = await embedChunks(embedder, chunks);
    const sourceUrl = doc.sourceUrl;
    await store.replaceDocument(
      {
        sourceId: catalog.id,
        path: doc.rel,
        sourceUrl,
        version,
        contentHash: hash,
      },
      chunks.map((c, i) => ({
        content: c.content,
        ordinal: c.ordinal,
        hash: contentHash(c.content),
        embedding: embeddings[i],
        metadata: {
          product: catalog.product,
          component: catalog.component,
          source_id: catalog.id,
          path: doc.rel,
          source_url: sourceUrl,
          version,
          status: catalog.status,
          audience: catalog.audience,
          suspect_injection: injectionDetector.detect(c.content).detected,
          ingested_at: new Date().toISOString(),
          content_hash: contentHash(c.content),
          chunk_kind: c.kind,
          ...doc.extraMeta,
        },
      })),
    );
    opts.metrics.documents += 1;
    opts.metrics.chunks += chunks.length;
  }
  if (!pruneMissing) {
    const read = new Set(docs.map((doc) => doc.rel));
    refused.push(...(await refusedUnreadPaths(store, opts, catalog, (stored) => !read.has(stored))));
  }
  // Refused content always leaves the index, even when the rest of the source is kept.
  opts.metrics.deleted += pruneMissing
    ? await store.deleteMissingDocuments(catalog.id, kept)
    : await store.deleteDocuments(catalog.id, refused);
}

async function ingestResolvedSource(
  store: KnowledgeStore,
  catalog: SourceEntry,
  filesRoot: SourceEntry,
  embedder: Embedder,
  opts: IngestOptions,
  gitSha: string | null,
): Promise<void> {
  assertDimension(null, embedder.dim, embedder.modelId);
  const injectionDetector = new InjectionDetector();
  const evaluate = opts.gate ?? defaultEvaluateGate;
  await store.upsertSource(catalog, embedder.modelId, embedder.dim);
  opts.metrics.sources += 1;
  const failedDirs: string[] = [];
  const files = await listSourceFiles(filesRoot, {
    onUnreadable: (dir, error) => {
      const reason = error instanceof Error ? error.message : String(error);
      log.warn({ source: catalog.id, path: dir || ".", reason }, "knowledge directory unreadable, keeping its index");
      failedDirs.push(dir);
    },
  });
  // Gate the same absolute path that a listed file is checked against.
  const gatePath = (rel: string) => path.join(filesRoot.location, rel);
  if (files.length === 0) {
    // An empty listing more often means a wrong glob or an unreadable tree than
    // an emptied source. A source is retired in the manifest.
    log.warn({ source: catalog.id }, "knowledge source matched no files, keeping its index");
    opts.metrics.unavailable += 1;
    const refused = await refusedUnreadPaths(store, opts, catalog, () => true, gatePath);
    opts.metrics.deleted += await store.deleteDocuments(catalog.id, refused);
    return;
  }
  const resolvedGitSha = gitSha ?? (filesRoot.kind === "http" ? null : await gitHead(filesRoot.location, opts.gitEnv));
  const kept: string[] = [];
  for (const file of files) {
    const pathGate = evaluate(file.path, null, catalog.confidentiality);
    if (!pathGate.ok && pathGate.rule) {
      await recordRefusal(store, opts, catalog.id, file.path, pathGate.rule);
      continue;
    }
    let text: string;
    let version: string | null;
    try {
      ({ text, version } = await readSourceFile(filesRoot, file.path, { gitSha: resolvedGitSha }));
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (e instanceof SourceUnavailableError) {
        // Only an http source reads over the network, and it lists one file.
        log.warn({ source: catalog.id, path: file.path, reason }, "knowledge source unavailable, keeping its index");
        opts.metrics.unavailable += 1;
        return;
      }
      log.warn({ source: catalog.id, path: file.path, reason }, "knowledge source read failed");
      throw e;
    }
    if (resolvedGitSha) version = resolvedGitSha;
    const contentGate = evaluate(file.path, text, catalog.confidentiality);
    if (!contentGate.ok && contentGate.rule) {
      await recordRefusal(store, opts, catalog.id, file.path, contentGate.rule);
      continue;
    }
    const hash = contentHash(documentIndexHashInput(file.rel, text, embedder.modelId));
    kept.push(file.rel);
    const sourceUrl = citeUrl(catalog, file.rel);
    const stored = await store.getDocumentState(catalog.id, file.rel);
    if (!opts.full && stored?.contentHash === hash) {
      const refreshed = versionToStore(catalog.kind, version, stored.version);
      if (stored.sourceUrl !== sourceUrl || stored.version !== refreshed) {
        await store.refreshDocument({ sourceId: catalog.id, path: file.rel, sourceUrl, version: refreshed });
      }
      opts.metrics.skippedUnchanged += 1;
      continue;
    }
    version = versionToStore(catalog.kind, version, null);
    const chunks = chunkFile(file.path, text).map((c) => ({
      ...c,
      content: withPathPrefix(file.rel, c.content),
    }));
    const embeddings = await embedChunks(embedder, chunks);
    await store.replaceDocument(
      {
        sourceId: catalog.id,
        path: file.rel,
        sourceUrl,
        version,
        contentHash: hash,
      },
      chunks.map((c, i) => ({
        content: c.content,
        ordinal: c.ordinal,
        hash: contentHash(c.content),
        embedding: embeddings[i],
        metadata: {
          product: catalog.product,
          component: catalog.component,
          source_id: catalog.id,
          path: file.rel,
          source_url: sourceUrl,
          version,
          status: catalog.status,
          audience: catalog.audience,
          // F-03: the corpus is a stored injection vector. Flag chunks whose
          // content trips the detector; retrieval down-ranks them.
          suspect_injection: injectionDetector.detect(c.content).detected,
          ingested_at: new Date().toISOString(),
          content_hash: contentHash(c.content),
          chunk_kind: c.kind,
        },
      })),
    );
    opts.metrics.documents += 1;
    opts.metrics.chunks += chunks.length;
  }
  if (failedDirs.length > 0) {
    // A file the globs no longer select is removed, whether or not it can be read.
    const hiddenBy = (dir: string, stored: string) =>
      stored.startsWith(dir + path.sep) && selectedByGlobs(stored, filesRoot.include, filesRoot.exclude);
    const hidden = (stored: string) => failedDirs.some((dir) => hiddenBy(dir, stored));
    const stored = await store.listDocumentPaths(catalog.id);
    // Not an outage when nothing below the directory is indexed or could be selected.
    opts.metrics.unavailable += failedDirs.filter(
      (dir) => maySelectBelow(dir, filesRoot.include, filesRoot.exclude) || stored.some((rel) => hiddenBy(dir, rel)),
    ).length;
    const refused = new Set(await refusedUnreadPaths(store, opts, catalog, hidden, gatePath));
    kept.push(...stored.filter((rel) => hidden(rel) && !refused.has(rel)));
  }
  opts.metrics.deleted += await store.deleteMissingDocuments(catalog.id, kept);
}

export function emptyMetrics(): IngestMetrics {
  return {
    sources: 0,
    documents: 0,
    chunks: 0,
    skippedUnchanged: 0,
    skippedMissingLocal: 0,
    refused: 0,
    deleted: 0,
    unavailable: 0,
    refusedByRule: {},
  };
}
