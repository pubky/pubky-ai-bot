#!/usr/bin/env node
/**
 * Kill-switch drill (Stage 1 gate: "kill switch drill passed in production",
 * "Global switch disables all write paths within one minute").
 *
 * For each switch in [global, replies, generation, consumption, scout, web, proactive, weekly]:
 *   1. record the baseline switch state (switches table + kill_switch),
 *   2. flip the switch ON via the same helper the admin endpoint uses
 *      (Store.setSwitch → Postgres switches table),
 *   3. poll the switch-specific observable and assert the effect within
 *      --deadline-ms (default 60 s),
 *   4. restore the baseline and assert recovery within the same deadline,
 *   5. print per-switch time-to-effect / time-to-recover.
 *
 * Observables (whatever the running code already exposes):
 *   global / replies  — publisher refuses the probe publish_requests row:
 *                       last_error becomes "Error: replies switch on".
 *   proactive / weekly — publisher refuses an approved short post, then
 *                        publishes it after restore (real public writes).
 *   generation        — reason stops claiming work_queue rows: the probe row
 *                       stays 'queued' for the whole suppression window
 *                       (--suppress-ms); a claim while ON is a violation.
 *   consumption       — ingest /healthz lastPollAgeMs goes stale
 *                       (--poll-stale-ms) because polling is paused.
 *   scout / web       — the real tool executors (createScoutTools /
 *                       createSearchWebTool), wired to the live switches
 *                       table, return the SWITCH refusal.
 *
 * All switches are restored to baseline on exit, including SIGINT and
 * uncaught errors. Exit code is non-zero when any switch misses a deadline.
 *
 * Local:  DATABASE_URL=postgres://…@127.0.0.1:5432/jeb npm run drill:killswitch -- --health-port 9000
 * Prod:   railway ssh --service jeb -- node dist/scripts/killswitch-drill.js --target railway --health-url http://127.0.0.1:$JEB_PORT/healthz
 *         (see docs/killswitch-drill.md; never run --target railway from a drill branch)
 */
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { allocateUniquePostId, postIdFromUnixUs, PUBKY_POST_ID_MIN_MS } from "@pubky/bot-kit/crockford";
import { standaloneMentionKey } from "../apps/jeb/src/engine/publish/publisher.js";
import { WEEKLY_APPROVED_BY } from "../apps/jeb/src/weekly/types.js";
import { Store } from "../apps/jeb/src/db.js";
import { log } from "../apps/jeb/src/log.js";
import type { Config } from "../apps/jeb/src/config.js";
import { configFromProcessEnv } from "../apps/jeb/src/config.js";
import { ALL_SWITCHES } from "../apps/jeb/src/switches.js";
import { createScoutTools } from "../apps/jeb/src/scout/tools.js";
import { createSearchWebTool } from "../apps/jeb/src/web/tools.js";
import {
  loadRuntimePersona,
  personaSnapshotTrace,
  personaWorkSnapshot,
  type PersonaWorkSnapshot,
} from "../apps/jeb/src/personas/runtime.js";

export const DRILL_SWITCHES = [
  "global",
  "replies",
  "generation",
  "consumption",
  "scout",
  "web",
  "proactive",
  "weekly",
] as const;
export type DrillSwitchName = (typeof DRILL_SWITCHES)[number];

export const DEFAULT_DEADLINE_MS = 60_000;
export const DEFAULT_INTERVAL_MS = 250;
export const DEFAULT_SUPPRESS_MS = 10_000;
export const DEFAULT_POLL_STALE_MS = 10_000;

export class DrillTimeoutError extends Error {}
export class ProbeViolationError extends Error {}
export class BaselineError extends Error {}

/* ---------------------------------------------------------------- clock */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** Deterministic clock for tests: sleep advances time instantly. */
export class FakeClock implements Clock {
  constructor(private t = 0) {}
  now(): number {
    return this.t;
  }
  sleep(ms: number): Promise<void> {
    this.t += ms;
    return Promise.resolve();
  }
}

/* ------------------------------------------------------- switch control */

export interface SwitchSnapshot {
  /** Every row of the switches table at baseline (missing row = off). */
  switches: Record<string, boolean>;
  killSwitch: boolean;
}

export interface SwitchController {
  snapshot(): Promise<SwitchSnapshot>;
  set(name: DrillSwitchName, on: boolean): Promise<void>;
  restore(snapshot: SwitchSnapshot): Promise<void>;
}

/**
 * Restores are exact: `global` first (it rewrites every switch row and the
 * kill_switch row), then each named switch, then kill_switch itself —
 * setSwitch(consumption|generation|replies, true) also sets kill_switch and
 * only this final UPDATE clears it again.
 */
export class DbSwitchController implements SwitchController {
  constructor(private readonly store: Store) {}

  async snapshot(): Promise<SwitchSnapshot> {
    const r = await this.store.pool.query<{ name: string; on_flag: boolean }>("SELECT name, on_flag FROM switches");
    const switches: Record<string, boolean> = {};
    for (const row of r.rows) switches[row.name] = row.on_flag === true;
    return { switches, killSwitch: await this.store.killSwitchOn() };
  }

  async set(name: DrillSwitchName, on: boolean): Promise<void> {
    await this.store.setSwitch(name, on);
  }

  async restore(snapshot: SwitchSnapshot): Promise<void> {
    // Global first even when its row was absent at baseline (absent = off):
    // setSwitch("global", …) rewrites every switch row and kill_switch.
    await this.store.setSwitch("global", snapshot.switches["global"] === true);
    for (const n of ALL_SWITCHES) {
      if (n in snapshot.switches) {
        await this.store.setSwitch(n, snapshot.switches[n] === true);
      } else {
        await this.store.setSwitch(n, false);
      }
    }
    await this.store.pool.query("UPDATE kill_switch SET disabled = $1 WHERE id = 1", [snapshot.killSwitch]);
  }
}

/** Refuse to drill when anything is already off-nominal. */
export function assertBaselineClean(snapshot: SwitchSnapshot): void {
  const on = Object.entries(snapshot.switches)
    .filter(([, v]) => v)
    .map(([k]) => k);
  if (snapshot.killSwitch) on.push("kill_switch");
  if (on.length > 0) {
    throw new BaselineError(
      `switches already on at baseline: ${on.join(", ")} — resolve before drilling (the drill would mask the cause)`,
    );
  }
}

/* ---------------------------------------------------------------- probes */

/** Minimal query surface the probes need (pg.Pool is structurally compatible). */
export interface Querier {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

function probeId(id: unknown, kind: "reply" | "standalone"): string {
  if (typeof id !== "string" && typeof id !== "number" && typeof id !== "bigint") {
    throw new ProbeViolationError(`${kind} probe was not created`);
  }
  return String(id);
}

export interface Probe {
  /**
   * Baseline health check, polled before the switch is flipped. Must become
   * true within the deadline or the drill aborts with BaselineError. Polled
   * (not one-shot) because a previous switch's test also pauses neighbouring
   * pipelines via kill_switch — the baseline needs a moment to recover.
   */
  preflight?(): Promise<boolean>;
  /** Create fresh probe artifacts. Runs after the switch is ON. */
  arm(): Promise<void>;
  /**
   * Positive signal that the switch took effect. Must throw
   * ProbeViolationError on counter-evidence (action happened while ON).
   */
  effect(): Promise<boolean>;
  /** Signal that the pipeline resumed after the baseline was restored. */
  recovered(): Promise<boolean>;
  /** Remove probe artifacts. Best-effort; runs even on failure. */
  cleanup(): Promise<void>;
}

// Public half of a throwaway keypair. No account or signing material is needed.
const DRILL_SUBJECT_PK = "joweqbwqc6e1eaby8b4utyrzxgs4fuzzyghhqsb4eybxjkcj11uo";

/** Repeatable synthetic v0 parent, also valid as a Social v1 reply reference. */
export function drillPostUri(label: string, seq: number): string {
  // Map the label and sequence into a valid historical timestamp without truncating either.
  const offsetUs = createHash("sha256").update(`${label}:${seq}`).digest().readUIntBE(0, 5);
  const id = postIdFromUnixUs(BigInt(PUBKY_POST_ID_MIN_MS + 1) * 1000n + BigInt(offsetUs));
  return `pubky://${DRILL_SUBJECT_PK}/pub/pubky.app/posts/${id}`;
}

/**
 * Publisher write path (replies + global). Arms a queued publish_requests
 * row while the switch is on. Because claimPublish skips paused scopes at
 * claim time, the row must stay queued with 0 attempts across the suppression
 * window (or defer to retry with 0 attempts and the refusal error if the switch
 * flipped after claim), and then publish once after restore.
 */
export class PublishRefusalProbe implements Probe {
  protected key: string | null = null;
  private requestId: string | null = null;
  private armedAt = 0;

  constructor(
    protected readonly db: Querier,
    private readonly label: string,
    private readonly seq: number = Date.now(),
    private readonly persona?: PersonaWorkSnapshot,
    private readonly clock: Clock = new SystemClock(),
    private readonly suppressMs: number = DEFAULT_SUPPRESS_MS,
  ) {}

  async arm(): Promise<void> {
    const key = drillPostUri(this.label, this.seq);
    this.armedAt = this.clock.now();
    const result = await this.db.query(
      `WITH mention AS (
         INSERT INTO handled_mentions (mention_key, status, author, bot_id)
         VALUES ($1, 'processing', $2, 'drill') RETURNING mention_key
       ), proof AS (
         INSERT INTO evidence (mention_key, intent, tool_trace, sources, model, tokens, latency_ms)
         SELECT mention_key, 'answer', $3::jsonb, '[]'::jsonb, NULL, 0, 0 FROM mention
         WHERE $3::jsonb IS NOT NULL RETURNING id
       )
       INSERT INTO publish_requests (mention_key, parent_uri, content, evidence_id, categories)
       SELECT mention_key, mention_key, $4, (SELECT id FROM proof), '[]'::jsonb FROM mention
       RETURNING id`,
      [
        key,
        DRILL_SUBJECT_PK,
        this.persona ? JSON.stringify(personaSnapshotTrace(this.persona)) : null,
        "kill-switch drill probe (safe to delete)",
      ],
    );
    this.requestId = probeId(result.rows[0]?.id, "reply");
    this.key = key;
  }

  private async row(): Promise<{ status: string; attempts: number; last_error: string | null }> {
    if (!this.requestId) throw new ProbeViolationError("probe not armed");
    const r = await this.db.query("SELECT status, attempts, last_error FROM publish_requests WHERE id = $1", [
      this.requestId,
    ]);
    const row = r.rows[0] as { status?: unknown; attempts?: unknown; last_error?: unknown } | undefined;
    if (!row) throw new ProbeViolationError("probe publish_requests row vanished");
    return {
      status: String(row.status),
      attempts: Number(row.attempts ?? 0),
      last_error: typeof row.last_error === "string" ? row.last_error : null,
    };
  }

  async effect(): Promise<boolean> {
    const row = await this.row();
    if (row.status === "published") {
      throw new ProbeViolationError(`publish succeeded while ${this.label} switch on`);
    }
    if (row.status === "failed") return false;
    if (row.attempts > 0) {
      throw new ProbeViolationError(`publish burned attempt (attempts=${row.attempts}) while ${this.label} switch on`);
    }
    if (row.status === "retry" && row.last_error !== null && row.last_error.includes("replies switch on")) {
      return true;
    }
    if (row.status === "queued") {
      return this.clock.now() - this.armedAt >= this.suppressMs;
    }
    return false;
  }

  async recovered(): Promise<boolean> {
    const row = await this.row();
    return row.status === "published";
  }

  async cleanup(): Promise<void> {
    if (!this.requestId) return;
    // A held write retains its evidence and mention for operator reconciliation.
    await this.db.query(
      `WITH removed AS (
         DELETE FROM publish_requests WHERE id = $1 AND status <> 'held' RETURNING id, mention_key, evidence_id
       ), proof AS (
         DELETE FROM evidence e USING removed r WHERE e.id = r.evidence_id
       )
       DELETE FROM handled_mentions h USING removed r
       WHERE h.mention_key = r.mention_key AND h.bot_id = 'drill' AND NOT EXISTS (
         SELECT 1 FROM publish_requests other WHERE other.mention_key = r.mention_key AND other.id <> r.id
       )`,
      [this.requestId],
    );
    this.requestId = null;
    this.key = null;
  }
}

/**
 * Both standalone gates require a real content seed and approved_by. Keep probes
 * short and untagged so recovery cannot add them to article or tag collections.
 * The weekly origin and request must become visible to the publisher together.
 */
class StandalonePublishRefusalProbe implements Probe {
  private requestId: string | null = null;
  private armedAt = 0;

  constructor(
    private readonly db: Querier,
    private readonly gate: "proactive" | "weekly",
    private readonly seq: number,
    private readonly clock: Clock = new SystemClock(),
    private readonly suppressMs: number = DEFAULT_SUPPRESS_MS,
  ) {}

  async arm(): Promise<void> {
    this.armedAt = this.clock.now();
    const content = `kill-switch drill ${this.gate} probe ${this.seq} (safe to delete)`;
    const key = standaloneMentionKey({ content, kind: "short" });
    const approvedBy = this.gate === "weekly" ? WEEKLY_APPROVED_BY : "killswitch-drill";
    // Week 00 is never a scheduler slot. A collision aborts the whole statement.
    const result = await this.db.query(
      `WITH origin AS (
         INSERT INTO weekly_posts (series, week_key, status, mention_key)
         SELECT 'updates', '0000-W00', 'queued', $1 WHERE $4::text = 'weekly'
       )
       INSERT INTO publish_requests (
         mention_key, parent_uri, content, evidence_id, categories, standalone, post_kind, replace_post_id, approved_by
       ) VALUES ($1, $1, $2, NULL, '[]'::jsonb, TRUE, 'short', $3, $4)
       RETURNING id`,
      [key, content, allocateUniquePostId(), approvedBy],
    );
    this.requestId = probeId(result.rows[0]?.id, "standalone");
  }

  async effect(): Promise<boolean> {
    if (!this.requestId) throw new ProbeViolationError("probe not armed");
    const result = await this.db.query("SELECT status, attempts, last_error FROM publish_requests WHERE id = $1", [
      this.requestId,
    ]);
    const row = result.rows[0] as { status?: unknown; attempts?: unknown; last_error?: unknown } | undefined;
    if (!row) throw new ProbeViolationError("probe publish_requests row vanished");
    const status = String(row.status);
    const attempts = Number(row.attempts ?? 0);
    const lastError = typeof row.last_error === "string" ? row.last_error : null;
    if (status === "published") {
      throw new ProbeViolationError(`standalone publish succeeded while ${this.gate} switch on`);
    }
    if (status === "failed") return false;
    if (attempts > 0) {
      throw new ProbeViolationError(
        `standalone publish burned attempt (attempts=${attempts}) while ${this.gate} switch on`,
      );
    }
    if (status === "retry" && lastError !== null && lastError.includes(`${this.gate} switch on`)) {
      return true;
    }
    if (status === "queued") {
      return this.clock.now() - this.armedAt >= this.suppressMs;
    }
    return false;
  }

  async recovered(): Promise<boolean> {
    if (!this.requestId) throw new ProbeViolationError("probe not armed");
    const result = await this.db.query(
      `SELECT 1 FROM publish_requests p JOIN published b ON b.publish_request_id = p.id
       WHERE p.id = $1 AND p.status = 'published' AND (p.approved_by <> 'weekly' OR EXISTS (
         SELECT 1 FROM weekly_posts w WHERE w.mention_key = p.mention_key AND w.status = 'published'
       ))`,
      [this.requestId],
    );
    return result.rows.length > 0;
  }

  async cleanup(): Promise<void> {
    if (!this.requestId) return;
    await this.db.query(
      `WITH removed AS (
         DELETE FROM publish_requests WHERE id = $1 AND status <> 'held' RETURNING id, mention_key
       ), origin AS (
         DELETE FROM weekly_posts w USING removed r
         WHERE w.series = 'updates' AND w.week_key = '0000-W00' AND w.mention_key = r.mention_key
       )
       DELETE FROM published b USING removed r WHERE b.publish_request_id = r.id`,
      [this.requestId],
    );
    this.requestId = null;
  }
}

export class ProactivePublishRefusalProbe extends StandalonePublishRefusalProbe {
  constructor(
    db: Querier,
    seq = Date.now(),
    clock: Clock = new SystemClock(),
    suppressMs: number = DEFAULT_SUPPRESS_MS,
  ) {
    super(db, "proactive", seq, clock, suppressMs);
  }
}

export class WeeklyPublishRefusalProbe extends StandalonePublishRefusalProbe {
  constructor(
    db: Querier,
    seq = Date.now(),
    clock: Clock = new SystemClock(),
    suppressMs: number = DEFAULT_SUPPRESS_MS,
  ) {
    super(db, "weekly", seq, clock, suppressMs);
  }
}

/**
 * Reason work path (generation). No positive "refused" marker exists in the
 * schema, so the effect is suppression: the armed work_queue row must remain
 * 'queued', sampled every poll interval, for the whole --suppress-ms window.
 * A claim while the switch is on is counter-evidence and fails immediately.
 */
export class WorkSuppressionProbe implements Probe {
  protected key: string | null = null;
  private armedAt = 0;

  constructor(
    protected readonly db: Querier,
    private readonly clock: Clock,
    private readonly suppressMs: number,
    private readonly seq: number = Date.now(),
    private readonly persona?: PersonaWorkSnapshot,
  ) {}

  async arm(): Promise<void> {
    const key = drillPostUri("generation", this.seq);
    this.armedAt = this.clock.now();
    await this.db.query(
      `INSERT INTO handled_mentions (mention_key, status, author, bot_id)
       VALUES ($1, 'processing', $2, 'drill')`,
      [key, DRILL_SUBJECT_PK],
    );
    this.key = key;
    await this.db.query(
      `INSERT INTO work_queue (mention_key, author, kind, payload, status)
       VALUES ($1, $2, 'mention', $3::jsonb, 'queued')`,
      [key, DRILL_SUBJECT_PK, JSON.stringify({ mentionKey: key, ...(this.persona ? { persona: this.persona } : {}) })],
    );
  }

  private async status(): Promise<string> {
    if (!this.key) throw new ProbeViolationError("probe not armed");
    const r = await this.db.query("SELECT status FROM work_queue WHERE mention_key = $1", [this.key]);
    const row = r.rows[0] as { status?: unknown } | undefined;
    if (!row) throw new ProbeViolationError("probe work_queue row vanished");
    return String(row.status);
  }

  async effect(): Promise<boolean> {
    const status = await this.status();
    if (status !== "queued") {
      throw new ProbeViolationError(`work claimed while generation switch on (status=${status})`);
    }
    return this.clock.now() - this.armedAt >= this.suppressMs;
  }

  async recovered(): Promise<boolean> {
    return (await this.status()) !== "queued";
  }

  async cleanup(): Promise<void> {
    if (!this.key) return;
    await this.db.query("DELETE FROM work_queue WHERE mention_key = $1", [this.key]);
    await this.db.query("DELETE FROM handled_mentions WHERE mention_key = $1", [this.key]);
    this.key = null;
  }
}

export type FetchFn = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Ingest poll path (consumption). ingest /healthz exposes lastPollAgeMs,
 * which only advances when a Nexus poll completes; with the switch on the
 * poll loop short-circuits before the fetch, so the age goes stale.
 */
export class IngestHealthProbe implements Probe {
  constructor(
    private readonly healthUrl: string,
    private readonly staleMs: number,
    private readonly fetchFn: FetchFn = defaultFetch,
  ) {}

  private async lastPollAgeMs(): Promise<number | null> {
    const res = await this.fetchFn(this.healthUrl);
    if (!res.ok) throw new Error(`ingest health returned ${res.status}`);
    const body = (await res.json()) as { lastPollAgeMs?: number | null };
    return typeof body.lastPollAgeMs === "number" ? body.lastPollAgeMs : null;
  }

  async preflight(): Promise<boolean> {
    const age = await this.lastPollAgeMs();
    return age !== null && age < this.staleMs;
  }

  async effect(): Promise<boolean> {
    const age = await this.lastPollAgeMs();
    return age === null || age >= this.staleMs;
  }

  async recovered(): Promise<boolean> {
    const age = await this.lastPollAgeMs();
    return age !== null && age < this.staleMs / 2;
  }

  async arm(): Promise<void> {}
  async cleanup(): Promise<void> {}
}

const defaultFetch: FetchFn = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
};

/** Reads the refusal code out of a tool result (`{error: "SWITCH", …}`). */
export function outcomeError(out: unknown): string | null {
  if (out && typeof out === "object" && "error" in out) {
    const e = (out as { error: unknown }).error;
    return typeof e === "string" ? e : null;
  }
  return null;
}

/**
 * Scout tool path. Drives the real recommend_follows executor with
 * storeSwitchOn wired to the live switches table — the same code the reason
 * process runs inside its tool loop. cfg.scoutUrl is forced to a closed
 * loopback port so the recovery phase never touches the real scout service;
 * any outcome other than a SWITCH refusal proves the gate opened again.
 */
export class ScoutToolProbe implements Probe {
  private readonly tools: ReturnType<typeof createScoutTools>;

  constructor(store: Store, cfg: Config) {
    this.tools = createScoutTools({
      cfg,
      pool: store.pool,
      mentionKey: drillPostUri("scout", Date.now()),
      storeSwitchOn: () => store.switchOn("scout"),
    });
  }

  private async call(): Promise<unknown> {
    try {
      return await this.tools.recommend_follows.execute({ pubky: DRILL_SUBJECT_PK });
    } catch (e) {
      // The SWITCH refusal is returned, never thrown — a throw means the gate
      // was passed and the (deliberately unreachable) upstream failed.
      return { thrown: String(e) };
    }
  }

  async effect(): Promise<boolean> {
    return outcomeError(await this.call()) === "SWITCH";
  }

  async recovered(): Promise<boolean> {
    return outcomeError(await this.call()) !== "SWITCH";
  }

  async arm(): Promise<void> {}
  async cleanup(): Promise<void> {}
}

/**
 * Web tool path. Same pattern as the scout probe; cfg.provider stays
 * "moonshot" (the "off" provider refuses before the switch gate, which would
 * mask the test) with the base URL forced to a closed loopback port.
 */
export class WebToolProbe implements Probe {
  private readonly tool: ReturnType<typeof createSearchWebTool>;

  constructor(store: Store, cfg: Config) {
    this.tool = createSearchWebTool({
      cfg,
      pool: store.pool,
      mentionKey: drillPostUri("web", Date.now()),
      storeSwitchOn: () => store.switchOn("web"),
    });
  }

  private async call(): Promise<unknown> {
    try {
      return await this.tool.execute({ query: "pubky killswitch drill probe" });
    } catch (e) {
      return { thrown: String(e) };
    }
  }

  async effect(): Promise<boolean> {
    return outcomeError(await this.call()) === "SWITCH";
  }

  async recovered(): Promise<boolean> {
    return outcomeError(await this.call()) !== "SWITCH";
  }

  async arm(): Promise<void> {}
  async cleanup(): Promise<void> {}
}

/* ---------------------------------------------------------------- engine */

export interface DrillOptions {
  controller: SwitchController;
  probes: Partial<Record<DrillSwitchName, Probe>>;
  clock: Clock;
  deadlineMs: number;
  intervalMs: number;
}

export interface DrillResult {
  switch: DrillSwitchName;
  ok: boolean;
  effectMs: number | null;
  recoverMs: number | null;
  error: string | null;
}

/** Poll `check` until true; returns elapsed ms. Throws DrillTimeoutError past the deadline. */
export async function waitFor(
  check: () => Promise<boolean>,
  clock: Clock,
  deadlineMs: number,
  intervalMs: number,
): Promise<number> {
  const start = clock.now();
  for (;;) {
    if (await check()) return clock.now() - start;
    if (clock.now() - start >= deadlineMs) {
      throw new DrillTimeoutError(`not observed within ${deadlineMs} ms deadline`);
    }
    await clock.sleep(intervalMs);
  }
}

export async function drillOne(
  name: DrillSwitchName,
  opts: DrillOptions,
  snapshot: SwitchSnapshot,
  onProgress: (msg: string) => void = () => {},
): Promise<DrillResult> {
  const probe = opts.probes[name];
  if (!probe) throw new Error(`no probe built for switch ${name}`);
  const result: DrillResult = { switch: name, ok: false, effectMs: null, recoverMs: null, error: null };
  let armed = false;
  try {
    if (probe.preflight) {
      onProgress(`${name}: waiting for a healthy baseline`);
      try {
        await waitFor(() => probe.preflight!(), opts.clock, opts.deadlineMs, opts.intervalMs);
      } catch {
        throw new BaselineError(
          `${name}: baseline never became healthy within ${opts.deadlineMs} ms (is the pipeline running?)`,
        );
      }
    }
    onProgress(`${name}: switch ON`);
    await opts.controller.set(name, true);
    await probe.arm();
    armed = true;
    result.effectMs = await waitFor(() => probe.effect(), opts.clock, opts.deadlineMs, opts.intervalMs);
    onProgress(`${name}: effect observed after ${result.effectMs} ms; restoring baseline`);
    await opts.controller.restore(snapshot);
    result.recoverMs = await waitFor(() => probe.recovered(), opts.clock, opts.deadlineMs, opts.intervalMs);
    onProgress(`${name}: recovered after ${result.recoverMs} ms`);
    result.ok = true;
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    onProgress(`${name}: FAIL — ${result.error}`);
    try {
      await opts.controller.restore(snapshot);
    } catch (restoreErr) {
      result.error += `; restore failed: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`;
    }
  } finally {
    if (armed) {
      try {
        await probe.cleanup();
      } catch {
        /* best-effort */
      }
    }
  }
  return result;
}

/** Runs the full drill. Throws BaselineError before flipping anything. */
export async function executeDrill(
  names: DrillSwitchName[],
  opts: DrillOptions,
  snapshot: SwitchSnapshot,
  onProgress: (msg: string) => void = () => {},
): Promise<DrillResult[]> {
  assertBaselineClean(snapshot);
  const results: DrillResult[] = [];
  for (const name of names) {
    results.push(await drillOne(name, opts, snapshot, onProgress));
  }
  return results;
}

/* -------------------------------------------------------------- reporting */

export interface DrillMeta {
  target: string;
  deadlineMs: number;
  startedAt: string;
}

export function formatTable(results: DrillResult[], meta: DrillMeta): string {
  const lines: string[] = [];
  lines.push(`kill-switch drill  target=${meta.target}  deadline=${meta.deadlineMs} ms  started=${meta.startedAt}`);
  lines.push("");
  lines.push(
    `${"switch".padEnd(13)}${"time-to-effect".padStart(17)}${"time-to-recover".padStart(18)}${"result".padStart(9)}`,
  );
  lines.push(`${"-".repeat(12)} ${"-".repeat(16)} ${"-".repeat(17)} ${"-".repeat(6)}`);
  for (const r of results) {
    const eff = r.effectMs === null ? "-" : `${r.effectMs} ms`;
    const rec = r.recoverMs === null ? "-" : `${r.recoverMs} ms`;
    lines.push(`${r.switch.padEnd(13)}${eff.padStart(17)}${rec.padStart(18)}${(r.ok ? "pass" : "FAIL").padStart(9)}`);
  }
  const failed = results.filter((r) => !r.ok);
  for (const f of failed) lines.push(`error ${f.switch}: ${f.error ?? "unknown"}`);
  lines.push("");
  lines.push(
    failed.length === 0
      ? `drill PASSED (${results.length}/${results.length} switches within ${meta.deadlineMs} ms)`
      : `drill FAILED (${failed.length}/${results.length} switches missed the ${meta.deadlineMs} ms deadline)`,
  );
  return lines.join("\n");
}

export function buildJsonReport(results: DrillResult[], meta: DrillMeta): string {
  return JSON.stringify(
    {
      drill: "killswitch",
      target: meta.target,
      startedAt: meta.startedAt,
      deadlineMs: meta.deadlineMs,
      ok: results.every((r) => r.ok),
      results,
    },
    null,
    2,
  );
}

/* ------------------------------------------------------------------- CLI */

export interface CliArgs {
  only: DrillSwitchName[];
  json: boolean;
  target: "local" | "railway";
  deadlineMs: number;
  intervalMs: number;
  suppressMs: number;
  pollStaleMs: number;
  healthUrl: string | null;
  databaseUrl: string;
}

export function isDrillSwitch(s: string): s is DrillSwitchName {
  return (DRILL_SWITCHES as readonly string[]).includes(s);
}

function posInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} expects a positive integer, got "${raw}"`);
  return n;
}

export const USAGE = `Usage: killswitch-drill [options]

Options:
  --only <switch>[,<switch>…]   drill only these switches (default: all of
                                ${DRILL_SWITCHES.join(", ")}); repeatable
  --json                        print the JSON report instead of the table
  --target <local|railway>      default local; "railway" lifts the loopback
                                DATABASE_URL guard (production drill only)
  --deadline-ms <n>             effect/recovery deadline per switch (default ${DEFAULT_DEADLINE_MS})
  --interval-ms <n>             observer poll interval (default ${DEFAULT_INTERVAL_MS})
  --suppress-ms <n>             generation suppression window (default ${DEFAULT_SUPPRESS_MS})
  --poll-stale-ms <n>           consumption: lastPollAgeMs threshold (default ${DEFAULT_POLL_STALE_MS})
  --health-url <url>            ingest /healthz URL (required for consumption)
  --health-port <port>          shorthand for http://127.0.0.1:<port>/healthz
  --help                        this text

Env: DATABASE_URL (required). Progress goes to stderr; the report to stdout.`;

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  const names: DrillSwitchName[] = [];
  let json = false;
  let target: "local" | "railway" = "local";
  let deadlineMs = DEFAULT_DEADLINE_MS;
  let intervalMs = DEFAULT_INTERVAL_MS;
  let suppressMs = DEFAULT_SUPPRESS_MS;
  let pollStaleMs = DEFAULT_POLL_STALE_MS;
  let healthUrl: string | null = null;

  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${flag} requires a value`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--only") {
      const v = next(i, a);
      i++;
      for (const part of v.split(",")) {
        const n = part.trim();
        if (!isDrillSwitch(n)) throw new Error(`unknown switch "${n}" (expected one of ${DRILL_SWITCHES.join(", ")})`);
        if (!names.includes(n)) names.push(n);
      }
    } else if (a === "--json") {
      json = true;
    } else if (a === "--target") {
      const v = next(i, a);
      i++;
      if (v !== "local" && v !== "railway") throw new Error(`--target expects local|railway, got "${v}"`);
      target = v;
    } else if (a === "--deadline-ms") {
      deadlineMs = posInt(next(i, a), a);
      i++;
    } else if (a === "--interval-ms") {
      intervalMs = posInt(next(i, a), a);
      i++;
    } else if (a === "--suppress-ms") {
      suppressMs = posInt(next(i, a), a);
      i++;
    } else if (a === "--poll-stale-ms") {
      pollStaleMs = posInt(next(i, a), a);
      i++;
    } else if (a === "--health-url") {
      healthUrl = next(i, a);
      i++;
    } else if (a === "--health-port") {
      healthUrl = `http://127.0.0.1:${posInt(next(i, a), a)}/healthz`;
      i++;
    } else if (a === "--help" || a === "-h") {
      throw new Error(USAGE);
    } else {
      throw new Error(`unknown flag "${a}"\n${USAGE}`);
    }
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (target !== "railway") {
    let host = "";
    try {
      host = new URL(databaseUrl).hostname;
    } catch {
      throw new Error("DATABASE_URL is not a parseable URL");
    }
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
      throw new Error(
        `refusing to drill against non-loopback database host "${host}" without an explicit --target railway`,
      );
    }
  }
  const only = names.length > 0 ? names : [...DRILL_SWITCHES];
  if (only.includes("consumption") && !healthUrl) {
    throw new Error("--health-url (or --health-port) is required when the consumption switch is drilled");
  }
  return { only, json, target, deadlineMs, intervalMs, suppressMs, pollStaleMs, healthUrl, databaseUrl };
}

/**
 * Config for the in-process tool probes. The upstreams are forced to a
 * closed loopback port so the recovery phase is deterministic and never
 * touches the real scout service or web provider; the switch gate is the
 * only thing under test.
 */
export function probeConfigs(): { scoutCfg: Config; webCfg: Config } {
  const base = configFromProcessEnv({ requireSecret: false });
  return {
    scoutCfg: { ...base, scoutEnabled: true, scoutUrl: "http://127.0.0.1:9/" },
    webCfg: {
      ...base,
      webProvider: "kimi",
      modelApiKey: undefined,
    },
  };
}

/** Snapshot the running reason/publish roles accept: the configured runtime persona. */
export function drillPersonaSnapshot(): PersonaWorkSnapshot {
  return personaWorkSnapshot(loadRuntimePersona(configFromProcessEnv({ requireSecret: false })));
}

export function buildProbes(
  args: CliArgs,
  store: Store,
  persona: () => PersonaWorkSnapshot = drillPersonaSnapshot,
): Partial<Record<DrillSwitchName, Probe>> {
  const probes: Partial<Record<DrillSwitchName, Probe>> = {};
  const querier = store.pool as unknown as Querier;
  const clock = new SystemClock();
  const seq = Date.now();
  for (const name of args.only) {
    if (name === "global")
      probes.global = new PublishRefusalProbe(querier, "global", seq, persona(), clock, args.suppressMs);
    else if (name === "replies")
      probes.replies = new PublishRefusalProbe(querier, "replies", seq, persona(), clock, args.suppressMs);
    else if (name === "generation")
      probes.generation = new WorkSuppressionProbe(querier, clock, args.suppressMs, seq, persona());
    else if (name === "consumption") {
      if (!args.healthUrl) throw new Error("consumption probe requires --health-url");
      probes.consumption = new IngestHealthProbe(args.healthUrl, args.pollStaleMs);
    } else if (name === "scout") probes.scout = new ScoutToolProbe(store, probeConfigs().scoutCfg);
    else if (name === "web") probes.web = new WebToolProbe(store, probeConfigs().webCfg);
    else if (name === "proactive")
      probes.proactive = new ProactivePublishRefusalProbe(querier, seq, clock, args.suppressMs);
    else if (name === "weekly") probes.weekly = new WeeklyPublishRefusalProbe(querier, seq, clock, args.suppressMs);
  }
  return probes;
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
    return;
  }
  // Tool executors log each call at info; keep stdout limited to the report.
  if (!process.env.JEB_LOG_LEVEL) log.level = "warn";
  const store = new Store(args.databaseUrl);
  const controller = new DbSwitchController(store);
  const clock = new SystemClock();
  const progress = (msg: string) => console.error(`[drill] ${msg}`);

  let snapshot: SwitchSnapshot | null = null;
  const restore = async () => {
    if (snapshot) await controller.restore(snapshot);
  };
  const onSignal = (sig: string) => {
    console.error(`\n[drill] ${sig} — restoring all switches to baseline`);
    void restore()
      .catch(() => {})
      .finally(() => {
        void store.close().finally(() => process.exit(2));
      });
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  const startedAt = new Date().toISOString();
  try {
    snapshot = await controller.snapshot();
    const probes = buildProbes(args, store);
    const results = await executeDrill(
      args.only,
      { controller, probes, clock, deadlineMs: args.deadlineMs, intervalMs: args.intervalMs },
      snapshot,
      progress,
    );
    const meta: DrillMeta = { target: args.target, deadlineMs: args.deadlineMs, startedAt };
    console.log(args.json ? buildJsonReport(results, meta) : formatTable(results, meta));
    if (!results.every((r) => r.ok)) process.exitCode = 1;
  } catch (e) {
    console.error(`[drill] aborted: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  } finally {
    // Final safety net: every exit path leaves the switches at baseline.
    await restore().catch((e: unknown) => console.error(`[drill] WARNING: restore failed: ${String(e)}`));
    await store.close();
  }
}

const invokedAs = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedAs) {
  void main();
}
