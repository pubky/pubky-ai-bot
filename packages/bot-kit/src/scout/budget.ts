import type pg from "pg";
import { ScoutToolError } from "./client.js";
import { log } from "../log.js";
import type { ScoutBudgetConfig, ScoutEnvSwitchOn } from "./scout-config.js";
import { assertCeiling, type PersonaLedgerIdentity } from "../policy/persona-ledger.js";

export { noteScoutOutcome, resetScoutBreakerForTests, scoutBreakerBlocked, ScoutCircuitBreaker } from "./circuit.js";

export interface BudgetGate {
  blocked: boolean;
  reason?: string;
}

/** Time the request behind a reservation has left. Read again at every step, so it must be live. */
export type RemainingMs = () => number;

/** The request ran out of time while it waited for admission. Not a denial: the cap may still have room. */
export class AdmissionDeadlineError extends Error {
  constructor() {
    super("request deadline passed before admission");
    this.name = "AdmissionDeadlineError";
  }
}

/** For a read the caller can do without: too late counts as not admitted. */
export async function admittedInTime(admission: Promise<boolean>): Promise<boolean> {
  try {
    return await admission;
  } catch (error) {
    if (error instanceof AdmissionDeadlineError) return false;
    throw error;
  }
}

export type ComposedQueryBudget = {
  allow(owner: string, remainingMs?: RemainingMs): Promise<boolean>;
};

export type C5ScoutBudget = {
  reserve(owner: string, queries: number, now?: Date, remainingMs?: RemainingMs): Promise<boolean>;
};

type OwnerBudgetOptions = {
  ownerKey: (owner: string) => string;
  ownerDailyCap: number;
};

export function memoryC5ScoutBudget(
  cap: number,
  now: () => Date = () => new Date(),
): C5ScoutBudget & { counts: Map<string, number> } {
  const counts = new Map<string, number>();
  return {
    counts,
    async reserve(owner, queries, clock = now()) {
      const key = `${clock.toISOString().slice(0, 10)}:${owner}`;
      const used = counts.get(key) ?? 0;
      if (used + queries > cap) return false;
      counts.set(key, used + queries);
      return true;
    },
  };
}

export function postgresC5ScoutBudget(
  pool: ScoutBudgetPool,
  opts: OwnerBudgetOptions & { tool: string },
): C5ScoutBudget {
  return {
    async reserve(owner, queries, _now, remainingMs) {
      if (!Number.isInteger(queries) || queries < 1) return false;
      const key = opts.ownerKey(owner);
      const reserve = async (db: Pick<pg.Pool, "query">): Promise<ReservedSlots> => {
        const used = await db.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM scout_queries
           WHERE tool = $1 AND mention_key = $2 AND created_at >= ${UTC_DAY_START_SQL}
             AND (ok = TRUE OR error_code = 'BUDGET_RESERVED')`,
          [opts.tool, key],
        );
        if (Number(used.rows[0]?.n ?? 0) + queries > opts.ownerDailyCap) return null;
        const slots: ReservedSlot[] = [];
        for (let i = 0; i < queries; i += 1) {
          const inserted = await db.query<ReservedSlot>(
            `INSERT INTO scout_queries
             (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, error_code, mention_key)
             VALUES ($1, $2, $3, 0, FALSE, 0, FALSE, 'BUDGET_RESERVED', $4)
             RETURNING ${RESERVED_SLOT_SQL}`,
            [opts.tool, "budget-reservation", "budget-reservation", key],
          );
          slots.push(...inserted.rows);
        }
        return slots;
      };
      // A query-only pool cannot hold a transaction, so it reserves unlocked.
      return pool.connect
        ? withScoutBudgetLock(pool, opts.tool, key, reserve, remainingMs)
        : (await reserve(pool)) !== null;
    },
  };
}

const COMPOSED_TOOL = "composed_cypher";

type ComposedBudgetOptions = OwnerBudgetOptions & { globalDailyCap: number };

export function memoryComposedQueryBudget(
  opts: ComposedBudgetOptions & { now?: () => Date },
): ComposedQueryBudget & { ownerCounts: Map<string, number>; globalCount: () => number } {
  const ownerCounts = new Map<string, number>();
  let global = 0;
  const { ownerDailyCap, globalDailyCap } = opts;
  const currentDay = () => (opts.now ?? (() => new Date()))().toISOString().slice(0, 10);
  const key = (owner: string) => `${currentDay()}:${opts.ownerKey(owner)}`;
  let activeDay = currentDay();
  const resetIfDayChanged = () => {
    const day = currentDay();
    if (day !== activeDay) {
      ownerCounts.clear();
      global = 0;
      activeDay = day;
    }
  };
  return {
    ownerCounts,
    globalCount: () => {
      resetIfDayChanged();
      return global;
    },
    async allow(owner) {
      resetIfDayChanged();
      const ownerKey = key(owner);
      const count = ownerCounts.get(ownerKey) ?? 0;
      if (count >= ownerDailyCap || global >= globalDailyCap) return false;
      ownerCounts.set(ownerKey, count + 1);
      global += 1;
      return true;
    },
  };
}

export type ScoutBudgetPool = Pick<pg.Pool, "query"> & Partial<Pick<pg.Pool, "connect">>;

/**
 * Longest wait for the lock in `withScoutBudgetLock`. A stalled holder must not
 * queue pool connections behind it. `reserveScoutCall` waits without a bound.
 */
export const SCOUT_BUDGET_LOCK_TIMEOUT = "2s";
const SCOUT_BUDGET_LOCK_TIMEOUT_MS = 2_000;
const LOCK_NOT_AVAILABLE = "55P03";
const STATEMENT_CANCELED = "57014";

function hasTransactions(pool: ScoutBudgetPool): pool is Required<ScoutBudgetPool> {
  return pool.connect !== undefined;
}

/**
 * A row that an admission wrote. After a crash the server can hand out an id
 * again, so the time of the transaction is part of its identity.
 */
export interface ReservedSlot {
  id: string;
  at: string;
}

/** The rows of an admission, so that a late one can be taken back. Null when the cap is reached. */
export type ReservedSlots = ReservedSlot[] | null;

/** For `RETURNING` in the insert of a reservation. */
export const RESERVED_SLOT_SQL = "id::text AS id, extract(epoch FROM created_at)::text AS at";

export function reservedSlots(inserted: { rows: ReservedSlot[] }): ReservedSlots {
  return inserted.rows.length > 0 ? inserted.rows : null;
}

/** Milliseconds for a PostgreSQL timeout setting. It reads 0 as no timeout, so never below 1. */
const timeoutMs = (left: number) => Math.max(1, Math.floor(left));

/**
 * Serialize reservations that share a ceiling on one checked-out connection.
 * A lock that stays contended past the timeout is a denial, not an error.
 *
 * `remainingMs` is one deadline for the whole admission: checkout, both locks,
 * the reservation and its commit. The caller gets an `AdmissionDeadlineError`
 * when it passes, even while a statement still runs. The transaction then ends
 * on its own and takes back what it reserved, because a slot must not be
 * charged for a read that never starts.
 */
export async function withScoutBudgetLock(
  pool: ScoutBudgetPool,
  tool: string,
  scope: string,
  reserve: (client: pg.PoolClient) => Promise<ReservedSlots>,
  remainingMs?: RemainingMs,
): Promise<boolean> {
  if (!hasTransactions(pool)) return false;
  if (!remainingMs) return admit(pool, tool, scope, reserve);
  if (remainingMs() < 1) throw new AdmissionDeadlineError();
  // Set when the caller has its answer. From then on nothing may stay charged.
  let answered = false;
  const admission = admit(pool, tool, scope, reserve, {
    remainingMs,
    expired: () => answered || remainingMs() < 1,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      answered = true;
      reject(new AdmissionDeadlineError());
    }, remainingMs());
  });
  try {
    return await Promise.race([admission, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function admit(
  pool: Required<ScoutBudgetPool>,
  tool: string,
  scope: string,
  reserve: (client: pg.PoolClient) => Promise<ReservedSlots>,
  clock?: { remainingMs: RemainingMs; expired: () => boolean },
): Promise<boolean> {
  const client = await pool.connect();
  // A checkout cannot be cancelled, so a late connection goes straight back.
  if (clock?.expired()) {
    client.release();
    throw new AdmissionDeadlineError();
  }
  const stopIfExpired = () => {
    if (clock?.expired()) throw new AdmissionDeadlineError();
  };
  const lockWaitMs = Math.min(SCOUT_BUDGET_LOCK_TIMEOUT_MS, clock?.remainingMs() ?? SCOUT_BUDGET_LOCK_TIMEOUT_MS);
  const lockWait = lockWaitMs < SCOUT_BUDGET_LOCK_TIMEOUT_MS ? `${timeoutMs(lockWaitMs)}ms` : SCOUT_BUDGET_LOCK_TIMEOUT;
  let slots: ReservedSlots = null;
  let committed = false;
  let discard = false;
  // pg also reports a lost connection as an event, which ends the process when nobody listens.
  const onError = () => {
    discard = true;
  };
  client.on("error", onError);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    client.off("error", onError);
    client.release(discard);
  };
  try {
    // The count must see the preceding holder's commit, even after a lock wait.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(`SET LOCAL lock_timeout = '${lockWait}'`);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [tool, scope]);
    stopIfExpired();
    // lock_timeout starts again for the table lock. This one ends the reservation with the request.
    if (clock) await client.query(`SET LOCAL statement_timeout = '${timeoutMs(clock.remainingMs())}ms'`);
    slots = await reserve(client);
    stopIfExpired();
    await client.query("COMMIT");
    committed = true;
    // No timeout covers the commit itself, so a slot can still be written too late.
    if (!clock?.expired()) return slots !== null;
    throw new AdmissionDeadlineError();
  } catch (error) {
    if (!committed) {
      try {
        await client.query("ROLLBACK");
        slots = null;
      } catch {
        discard = true;
      }
    }
    // Committed too late. The next request for this connection counts these slots, so they are taken back first. The
    // timeouts above ended with the transaction, so this one has its own.
    let delays = RECOVERY_DELAYS_MS;
    if (slots && !discard) {
      try {
        await takeBack(client, tool, scope, slots);
        slots = null;
      } catch {
        discard = true;
        // Whatever held the lock needs time, and others wait for a connection.
        delays = delays.slice(1);
      }
    }
    if (slots) {
      // That failed, or the connection was lost around the commit. Give up its place in the pool before asking for
      // another one. The caller gets its error now.
      release();
      void recoverSlots(pool, tool, scope, slots, delays);
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (clock && code === STATEMENT_CANCELED) throw new AdmissionDeadlineError();
    if (code !== LOCK_NOT_AVAILABLE) throw error;
    // A shortened wait ended with the request. The full wait is a contended lock.
    if (lockWait !== SCOUT_BUDGET_LOCK_TIMEOUT) throw new AdmissionDeadlineError();
    return false;
  } finally {
    release();
  }
}

/**
 * Waits before each attempt, long enough together for a database restart. One
 * attempt waits for the lock no longer than an admission does, so it does not
 * keep a connection from others.
 */
const RECOVERY_DELAYS_MS: readonly number[] = [0, 1_000, 5_000, 15_000, 30_000];

/**
 * Takes back slots that were committed too late or whose commit was not
 * answered. Never rejects. When every attempt fails, or the pool ends first,
 * the slots stay charged until the end of the UTC day.
 */
async function recoverSlots(
  pool: Required<ScoutBudgetPool>,
  tool: string,
  scope: string,
  slots: ReservedSlot[],
  delays: readonly number[],
): Promise<void> {
  let failure: unknown;
  for (const delay of delays) {
    // Not a reason to keep a stopping process alive.
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay).unref());
    try {
      await takeBackOnNewConnection(pool, tool, scope, slots);
      return;
    } catch (error) {
      failure = error;
    }
  }
  log.warn(
    { event: "scout_budget_release_failed", name: tool, slots: slots.length, err: failure },
    "late budget reservation may stay charged",
  );
}

async function takeBackOnNewConnection(
  pool: Required<ScoutBudgetPool>,
  tool: string,
  scope: string,
  slots: ReservedSlot[],
): Promise<void> {
  const client = await pool.connect();
  let discard = true;
  const onError = () => undefined;
  client.on("error", onError);
  try {
    await takeBack(client, tool, scope, slots);
    discard = false;
  } finally {
    client.off("error", onError);
    client.release(discard);
  }
}

/**
 * A lost transaction holds the lock until it is visible or gone, so this
 * waits for the lock first. The delete is a statement of its own, which then
 * sees the outcome.
 */
async function takeBack(client: pg.PoolClient, tool: string, scope: string, slots: ReservedSlot[]): Promise<void> {
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  await client.query(`SET LOCAL lock_timeout = '${SCOUT_BUDGET_LOCK_TIMEOUT}'`);
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [tool, scope]);
  await client.query(
    `DELETE FROM scout_queries
     WHERE tool = $1 AND error_code = 'BUDGET_RESERVED'
       AND (id, extract(epoch FROM created_at)) IN (SELECT * FROM unnest($2::bigint[], $3::numeric[]))`,
    [tool, slots.map((slot) => slot.id), slots.map((slot) => slot.at)],
  );
  await client.query("COMMIT");
}

export function postgresComposedQueryBudget(pool: ScoutBudgetPool, opts: ComposedBudgetOptions): ComposedQueryBudget {
  const { ownerDailyCap, globalDailyCap } = opts;
  return {
    async allow(owner, remainingMs) {
      const key = opts.ownerKey(owner);
      // Every owner competes for the same global slots.
      const reserve = async (client: pg.PoolClient) => {
        // The admission row is the slot. ScoutClient records the execution under
        // the same tool and key, so counting `ok` rows would charge a success twice.
        const reserved = await client.query<ReservedSlot>(
          `INSERT INTO scout_queries
             (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, error_code, mention_key)
           SELECT $1, $2, $2, 0, FALSE, 0, FALSE, 'BUDGET_RESERVED', $3
           FROM scout_queries
           WHERE tool = $1 AND created_at >= ${UTC_DAY_START_SQL}
             AND error_code = 'BUDGET_RESERVED'
           HAVING count(*) FILTER (WHERE mention_key = $3) < $4 AND count(*) < $5
           RETURNING ${RESERVED_SLOT_SQL}`,
          [COMPOSED_TOOL, "budget-reservation", key, ownerDailyCap, globalDailyCap],
        );
        return reservedSlots(reserved);
      };
      return withScoutBudgetLock(pool, COMPOSED_TOOL, "global", reserve, remainingMs);
    },
  };
}

export class ScoutCallBudgetError extends Error {
  constructor(public readonly code: "SCOUT_CALL_CAP" | "SCOUT_TIME_CAP") {
    super(code);
    this.name = "ScoutCallBudgetError";
  }
}

export class ScoutCallMeter {
  private calls = 0;
  private scoutMs = 0;
  private pendingReservations = 0;

  constructor(
    private readonly maxCalls = 10,
    private readonly maxScoutMs = 20_000,
  ) {}

  record(durationMs: number): void {
    if (this.pendingReservations > 0) this.pendingReservations -= 1;
    else this.calls += 1;
    this.scoutMs += Math.max(0, durationMs);
  }

  assertBudget(): void {
    if (this.calls > this.maxCalls) throw new ScoutCallBudgetError("SCOUT_CALL_CAP");
    if (this.scoutMs > this.maxScoutMs) throw new ScoutCallBudgetError("SCOUT_TIME_CAP");
  }

  /**
   * Pre-call gate (D2). `assertBudget` only notices a breach after the call
   * that caused it has already run; this refuses the call that would exceed
   * the cap.
   */
  assertCapacity(): void {
    if (this.calls >= this.maxCalls) throw new ScoutCallBudgetError("SCOUT_CALL_CAP");
    if (this.scoutMs >= this.maxScoutMs) throw new ScoutCallBudgetError("SCOUT_TIME_CAP");
  }

  reserve(): void {
    this.assertCapacity();
    this.calls += 1;
    this.pendingReservations += 1;
  }

  snapshot(): { calls: number; scoutMs: number } {
    return { calls: this.calls, scoutMs: this.scoutMs };
  }
}

/**
 * Caller keys that are reused across mentions/requests. The all-time
 * per-mention Scout cap must not apply to these — they are governed by
 * `checkNlqDailyBudget` (UTC-day ceiling) only. Jeb reason-loop keys are
 * unique per mention and are not persistent.
 */
export function isPersistentCallerKey(key: string, prefixes: readonly string[] = ["nlq:"]): boolean {
  return prefixes.some((prefix) => prefix.length > 0 && key.startsWith(prefix));
}

/** Inclusive start of the current UTC calendar day as timestamptz. */
export const UTC_DAY_START_SQL = `((now() AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE 'UTC'`;

export async function scoutSwitchBlocked(
  storeSwitchOn: () => Promise<boolean>,
  envSwitchOn?: ScoutEnvSwitchOn,
): Promise<boolean> {
  if (envSwitchOn?.("scout") || envSwitchOn?.("global")) return true;
  return storeSwitchOn();
}

export async function checkScoutBudgets(
  pool: pg.Pool,
  cfg: ScoutBudgetConfig,
  opts: { mentionKey?: string; author?: string; raw: boolean; persistent?: boolean },
): Promise<BudgetGate> {
  const day = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM scout_queries
     WHERE created_at >= ${UTC_DAY_START_SQL}
       AND ${COUNTED_SCOUT_CALL_SQL}`,
  );
  if (Number(day.rows[0]?.n ?? 0) >= cfg.scoutDailyCeiling) {
    return { blocked: true, reason: "daily_scout_ceiling" };
  }
  // Reason-loop keys are unique per mention, so all-time ≈ per mention.
  // Persistent callers pass `persistent` or
  // match `isPersistentCallerKey` and use checkNlqDailyBudget only.
  const persistent =
    opts.persistent ?? (opts.mentionKey ? isPersistentCallerKey(opts.mentionKey, cfg.persistentCallerPrefixes) : false);
  if (opts.mentionKey && !persistent) {
    const m = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM scout_queries
       WHERE mention_key = $1 AND ${COUNTED_SCOUT_CALL_SQL}`,
      [opts.mentionKey],
    );
    if (Number(m.rows[0]?.n ?? 0) >= cfg.scoutPerMentionCap) {
      return { blocked: true, reason: "per_mention_scout_cap" };
    }
  }
  if (opts.raw) {
    const g = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM scout_queries
       WHERE tool = 'query_graph' AND created_at >= ${UTC_DAY_START_SQL} AND ${rawCountedSql("")}`,
    );
    if (Number(g.rows[0]?.n ?? 0) >= cfg.scoutRawGlobalDaily) {
      return { blocked: true, reason: "raw_global_daily_cap" };
    }
    if (opts.author) {
      const u = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM scout_queries q
         JOIN handled_mentions h ON h.mention_key = q.mention_key
         WHERE q.tool = 'query_graph' AND h.author = $1 AND q.created_at >= ${UTC_DAY_START_SQL}
           AND ${rawCountedSql("q.")}`,
        [opts.author],
      );
      if (Number(u.rows[0]?.n ?? 0) >= cfg.scoutRawPerUserDaily) {
        return { blocked: true, reason: "raw_per_user_daily_cap" };
      }
    }
  }
  return { blocked: false };
}

/**
 * In-flight Scout tool-call admission row. The fleet daily, per-mention and
 * persona daily ceilings count it, and the raw caps count a `query_graph` one,
 * until it is released or older than `SCOUT_CALL_RESERVED_MAX_AGE`.
 * `checkNlqDailyBudget` counts every row of the UTC day on the mention key and
 * the `nlq:` prefix, this one included, whatever its age.
 */
export const SCOUT_CALL_RESERVED = "CALL_RESERVED";
/**
 * A call that died before releasing leaves its admission row behind. Past this
 * age the Scout ceilings stop counting the row; no tool call stays in flight
 * nearly this long.
 */
export const SCOUT_CALL_RESERVED_MAX_AGE = "10 minutes";
/** Rows the fleet, per-mention and persona ceilings count: successful queries plus fresh admissions. */
const COUNTED_SCOUT_CALL_SQL = `(ok = TRUE OR (error_code = '${SCOUT_CALL_RESERVED}'
         AND created_at > now() - interval '${SCOUT_CALL_RESERVED_MAX_AGE}'))`;

/**
 * Rows the raw `query_graph` caps count: every executed query, failed ones too,
 * plus fresh admissions. `alias` qualifies the columns inside a join.
 */
function rawCountedSql(alias: "" | "q."): string {
  return `(${alias}error_code IS DISTINCT FROM '${SCOUT_CALL_RESERVED}'
         OR ${alias}created_at > now() - interval '${SCOUT_CALL_RESERVED_MAX_AGE}')`;
}
const SCOUT_CALL_BUDGET_LOCK = "scout_call_budget";

/** Persona Scout layer; admitted in the same transaction as the fleet Scout layer. */
export type ScoutPersonaBudget = {
  identity: PersonaLedgerIdentity;
  dailyCeiling: number;
  perMentionCeiling: number;
};

export type ScoutCallReservation = BudgetGate & { reservationId?: string };

/**
 * Atomic Scout admission. Fleet daily, per-mention, raw, and persona daily
 * ceilings are read under one advisory lock and one `CALL_RESERVED` row is
 * inserted before the lock is released, so concurrent calls cannot all pass
 * the same remaining capacity. Persona and fleet count the same ledger unit
 * (successful upstream Scout queries plus in-flight admissions); the
 * per-mention ceiling is the lower of the persona and fleet values.
 */
export async function reserveScoutCall(
  pool: pg.Pool,
  cfg: ScoutBudgetConfig,
  opts: {
    tool: string;
    mentionKey?: string;
    author?: string;
    raw: boolean;
    persistent?: boolean;
    persona?: ScoutPersonaBudget;
  },
): Promise<ScoutCallReservation> {
  const persona = opts.persona;
  if (persona) {
    assertCeiling(persona.dailyCeiling, "persona scout ceiling");
    assertCeiling(persona.perMentionCeiling, "persona scout per-mention ceiling");
  }
  const effectiveCfg = persona
    ? { ...cfg, scoutPerMentionCap: Math.min(cfg.scoutPerMentionCap, persona.perMentionCeiling) }
    : cfg;
  if (typeof pool.connect !== "function") {
    if (persona) return { blocked: true, reason: "budgets_unavailable" };
    return checkScoutBudgets(pool, cfg, opts);
  }
  const client = await pool.connect();
  let discard = false;
  try {
    // The counts must see the preceding holder's commit, even after a lock wait.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    // No lock_timeout here: a timed-out wait would deny a graph lookup.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SCOUT_CALL_BUDGET_LOCK]);
    const gate = await checkScoutBudgets(client as unknown as pg.Pool, effectiveCfg, opts);
    if (gate.blocked) {
      await client.query("ROLLBACK");
      return gate;
    }
    if (persona) {
      const used = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM scout_queries
         WHERE persona_id = $1
           AND created_at >= ${UTC_DAY_START_SQL}
           AND ${COUNTED_SCOUT_CALL_SQL}`,
        [persona.identity.id],
      );
      if (Number(used.rows[0]?.n ?? 0) >= persona.dailyCeiling) {
        await client.query("ROLLBACK");
        return { blocked: true, reason: "persona_daily_scout_ceiling" };
      }
    }
    const inserted = persona
      ? await client.query<{ id: string }>(
          `INSERT INTO scout_queries (
             tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, error_code, mention_key,
             persona_id, persona_version, persona_manifest_hash, target_bot_pk
           )
           VALUES ($1, 'budget-reservation', 'budget-reservation', 0, FALSE, 0, FALSE, '${SCOUT_CALL_RESERVED}', $2,
                   $3, $4, $5, $6)
           RETURNING id::text`,
          [
            opts.tool,
            opts.mentionKey ?? null,
            persona.identity.id,
            persona.identity.version,
            persona.identity.manifestHash,
            persona.identity.botPk,
          ],
        )
      : await client.query<{ id: string }>(
          `INSERT INTO scout_queries
             (tool, cypher_hash, params_hash, rows, truncated, duration_ms, ok, error_code, mention_key)
           VALUES ($1, 'budget-reservation', 'budget-reservation', 0, FALSE, 0, FALSE, '${SCOUT_CALL_RESERVED}', $2)
           RETURNING id::text`,
          [opts.tool, opts.mentionKey ?? null],
        );
    await client.query("COMMIT");
    const reservationId = inserted.rows[0]?.id;
    if (!reservationId) throw new Error("scout budget reservation missing id");
    return { blocked: false, reservationId };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original reservation failure remains authoritative.
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

/**
 * Remove the exact in-flight admission row once the call finished. The
 * upstream queries the call made are already recorded as their own rows.
 * A row this never reaches stops counting toward the Scout ceilings after
 * `SCOUT_CALL_RESERVED_MAX_AGE`.
 */
export async function releaseScoutCall(pool: Pick<pg.Pool, "query">, reservationId: string): Promise<void> {
  await pool.query(`DELETE FROM scout_queries WHERE id = $1 AND error_code = '${SCOUT_CALL_RESERVED}'`, [
    reservationId,
  ]);
}

/**
 * NLQ daily ceiling: per caller key for today, then the global `nlq:%` total
 * for today. Both use `JEB_NLQ_DAILY_QUERIES`. Reason-loop keys are excluded
 * by the `nlq:` prefix.
 */
export async function checkNlqDailyBudget(
  pool: Pick<pg.Pool, "query">,
  ceiling: number,
  mentionKey?: string,
): Promise<BudgetGate> {
  if (mentionKey) {
    const per = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM scout_queries
       WHERE mention_key = $1 AND created_at >= ${UTC_DAY_START_SQL}`,
      [mentionKey],
    );
    if (Number(per.rows[0]?.n ?? 0) >= ceiling) {
      return { blocked: true, reason: "nlq_daily_ceiling" };
    }
  }
  const day = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM scout_queries
     WHERE mention_key LIKE 'nlq:%' AND created_at >= ${UTC_DAY_START_SQL}`,
  );
  if (Number(day.rows[0]?.n ?? 0) >= ceiling) {
    return { blocked: true, reason: "nlq_daily_ceiling" };
  }
  return { blocked: false };
}

export function budgetError(reason: string): ScoutToolError {
  return new ScoutToolError("BUDGET", `graph lookup unavailable right now (${reason})`);
}
