import pg from "pg";
import { randomUUID } from "node:crypto";
import type { TenantV1 } from "@pubky/pubchi-schemas";
import { ownerBudgetKey } from "./env.js";

export type BudgetCheck = { ok: true } | { ok: false; code: "BUDGET_EXCEEDED" };

export type BudgetReservation = {
  id: string;
  key: string;
  signerKey?: string;
  tokens: number;
  owner: string;
  utcDay: string;
};

export type TokenBudget = {
  check(tenant: TenantV1): Promise<BudgetCheck>;
  reserve(
    tenant: TenantV1,
    tokens: number,
    signer?: string,
  ): Promise<{ ok: true; reservation: BudgetReservation } | { ok: false; code: "BUDGET_EXCEEDED" }>;
  settle(reservation: BudgetReservation): Promise<void>;
  resize(reservation: BudgetReservation, tokens: number): Promise<BudgetReservation>;
  refund(reservation: BudgetReservation): Promise<void>;
  charge(tenant: TenantV1, tokens: number): Promise<void>;
};

export type TokenBucket = {
  take(tenant: TenantV1): boolean;
};

export function signerBudgetKey(owner: string, signer: string): string {
  return `pubchi:${owner}:signer:${signer}`;
}

const TERMINAL_RESERVATION_CAP = 100_000;

function clampCharge(tokens: number, perRequestCap: number): number {
  return Math.min(Math.max(0, tokens), perRequestCap);
}

function withLock<T>(tail: { p: Promise<unknown> }, fn: () => T | Promise<T>): Promise<T> {
  const run = tail.p.then(fn, fn);
  tail.p = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function pruneTerminalReservations(terminalReservations: Map<string, BudgetReservation>, utcDay: string): void {
  const yesterday = new Date(`${utcDay}T00:00:00.000Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const cutoff = yesterday.toISOString().slice(0, 10);
  for (const [id, reservation] of terminalReservations) {
    if (reservation.utcDay < cutoff) terminalReservations.delete(id);
  }
}

function pruneDailySpend(spendByDay: Map<string, number>, utcDay: string): void {
  const cutoff = new Date(`${utcDay}T00:00:00.000Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 2);
  const cutoffDay = cutoff.toISOString().slice(0, 10);
  for (const key of spendByDay.keys()) {
    const separator = key.lastIndexOf(":");
    if (separator >= 0 && key.slice(separator + 1) < cutoffDay) {
      spendByDay.delete(key);
    }
  }
}

function rememberTerminalReservation(
  terminalReservations: Map<string, BudgetReservation>,
  reservation: BudgetReservation,
): void {
  terminalReservations.set(reservation.id, reservation);
  if (terminalReservations.size > TERMINAL_RESERVATION_CAP) {
    const oldest = terminalReservations.keys().next().value;
    if (oldest) terminalReservations.delete(oldest);
  }
}

export function memoryTokenBudget(opts: {
  dailyCeiling: number;
  perRequestCap: number;
  signerDailyCeiling?: number;
}): TokenBudget & {
  spent: Map<string, number>;
  spentByDay: Map<string, number>;
  resized: Set<string>;
  terminalReservations: Map<string, BudgetReservation>;
} {
  const spent = new Map<string, number>();
  const spentByDay = new Map<string, number>();
  const signerSpent = new Map<string, number>();
  const signerSpentByDay = new Map<string, number>();
  const resized = new Set<string>();
  const resizedReservations = new Map<string, BudgetReservation>();
  const terminalReservations = new Map<string, BudgetReservation>();
  const lock = { p: Promise.resolve() as Promise<unknown> };
  const keyOf = (t: TenantV1) => ownerBudgetKey(t.owner);
  const utcDay = () => new Date().toISOString().slice(0, 10);
  const dayKey = (key: string, day: string) => `${key}:${day}`;
  const exposeCurrentDay = (key: string, day: string, amount: number) => {
    if (day === utcDay()) spent.set(key, amount);
  };
  return {
    spent,
    spentByDay,
    resized,
    async check(tenant) {
      const used = spentByDay.get(dayKey(keyOf(tenant), utcDay())) ?? 0;
      if (used >= opts.dailyCeiling) return { ok: false, code: "BUDGET_EXCEEDED" };
      if (used + opts.perRequestCap > opts.dailyCeiling) return { ok: false, code: "BUDGET_EXCEEDED" };
      return { ok: true };
    },
    reserve(tenant, tokens, signer) {
      return withLock(lock, () => {
        const add = clampCharge(tokens, opts.perRequestCap);
        const key = keyOf(tenant);
        const day = utcDay();
        pruneDailySpend(spentByDay, day);
        pruneDailySpend(signerSpentByDay, day);
        const ownerDayKey = dayKey(key, day);
        const signerKey = signer ? signerBudgetKey(tenant.owner, signer) : undefined;
        const signerDayKey = signerKey ? dayKey(signerKey, day) : undefined;
        const used = spentByDay.get(ownerDayKey) ?? 0;
        const signerUsed = signerDayKey ? (signerSpentByDay.get(signerDayKey) ?? 0) : 0;
        const signerCeiling = opts.signerDailyCeiling ?? opts.dailyCeiling;
        if (add <= 0)
          return {
            ok: true as const,
            reservation: { id: randomUUID(), key, signerKey, tokens: 0, owner: tenant.owner, utcDay: day },
          };
        if (used + add > opts.dailyCeiling || (signerKey && signerUsed + add > signerCeiling)) {
          return { ok: false as const, code: "BUDGET_EXCEEDED" as const };
        }
        spentByDay.set(ownerDayKey, used + add);
        exposeCurrentDay(key, day, used + add);
        if (signerKey && signerDayKey) {
          signerSpentByDay.set(signerDayKey, signerUsed + add);
          signerSpent.set(signerKey, signerUsed + add);
        }
        return {
          ok: true as const,
          reservation: { id: randomUUID(), key, signerKey, tokens: add, owner: tenant.owner, utcDay: day },
        };
      });
    },
    settle(reservation) {
      return withLock(lock, () => {
        const today = utcDay();
        pruneTerminalReservations(terminalReservations, today);
        pruneDailySpend(spentByDay, today);
        pruneDailySpend(signerSpentByDay, today);
        if (terminalReservations.has(reservation.id)) return;
        rememberTerminalReservation(terminalReservations, reservation);
        resized.delete(reservation.id);
        resizedReservations.delete(reservation.id);
      });
    },
    resize(reservation, tokens) {
      return withLock(lock, () => {
        const today = utcDay();
        pruneTerminalReservations(terminalReservations, today);
        pruneDailySpend(spentByDay, today);
        pruneDailySpend(signerSpentByDay, today);
        const terminal = terminalReservations.get(reservation.id);
        if (terminal) return terminal;
        const previous = resizedReservations.get(reservation.id);
        if (previous) return previous;
        const next = Math.max(0, Math.min(reservation.tokens, Math.floor(tokens)));
        const ownerSpent = Math.max(
          0,
          (spentByDay.get(dayKey(reservation.key, reservation.utcDay)) ?? 0) - (reservation.tokens - next),
        );
        spentByDay.set(dayKey(reservation.key, reservation.utcDay), ownerSpent);
        exposeCurrentDay(reservation.key, reservation.utcDay, ownerSpent);
        if (reservation.signerKey) {
          const signerSpentAmount = Math.max(
            0,
            (signerSpentByDay.get(dayKey(reservation.signerKey, reservation.utcDay)) ?? 0) -
              (reservation.tokens - next),
          );
          signerSpentByDay.set(dayKey(reservation.signerKey, reservation.utcDay), signerSpentAmount);
          signerSpent.set(reservation.signerKey, signerSpentAmount);
        }
        resized.add(reservation.id);
        const resizedReservation = { ...reservation, tokens: next };
        resizedReservations.set(reservation.id, resizedReservation);
        return resizedReservation;
      });
    },
    refund(reservation) {
      return withLock(lock, () => {
        const today = utcDay();
        pruneTerminalReservations(terminalReservations, today);
        pruneDailySpend(spentByDay, today);
        pruneDailySpend(signerSpentByDay, today);
        if (terminalReservations.has(reservation.id)) return;
        const resizedReservation = resizedReservations.get(reservation.id);
        if (resizedReservation) {
          resizedReservations.delete(reservation.id);
          resized.delete(reservation.id);
          if (resizedReservation.tokens > 0) {
            const ownerSpent = Math.max(
              0,
              (spentByDay.get(dayKey(resizedReservation.key, resizedReservation.utcDay)) ?? 0) -
                resizedReservation.tokens,
            );
            spentByDay.set(dayKey(resizedReservation.key, resizedReservation.utcDay), ownerSpent);
            exposeCurrentDay(resizedReservation.key, resizedReservation.utcDay, ownerSpent);
          }
          if (resizedReservation.signerKey && resizedReservation.tokens > 0) {
            const signerSpentAmount = Math.max(
              0,
              (signerSpentByDay.get(dayKey(resizedReservation.signerKey, resizedReservation.utcDay)) ?? 0) -
                resizedReservation.tokens,
            );
            signerSpentByDay.set(dayKey(resizedReservation.signerKey, resizedReservation.utcDay), signerSpentAmount);
            signerSpent.set(resizedReservation.signerKey, signerSpentAmount);
          }
          rememberTerminalReservation(terminalReservations, { ...resizedReservation, tokens: 0 });
          return;
        }
        if (reservation.tokens > 0) {
          const ownerSpent = Math.max(
            0,
            (spentByDay.get(dayKey(reservation.key, reservation.utcDay)) ?? 0) - reservation.tokens,
          );
          spentByDay.set(dayKey(reservation.key, reservation.utcDay), ownerSpent);
          exposeCurrentDay(reservation.key, reservation.utcDay, ownerSpent);
        }
        if (reservation.signerKey && reservation.tokens > 0) {
          const signerSpentAmount = Math.max(
            0,
            (signerSpentByDay.get(dayKey(reservation.signerKey, reservation.utcDay)) ?? 0) - reservation.tokens,
          );
          signerSpentByDay.set(dayKey(reservation.signerKey, reservation.utcDay), signerSpentAmount);
          signerSpent.set(reservation.signerKey, signerSpentAmount);
        }
        rememberTerminalReservation(terminalReservations, { ...reservation, tokens: 0 });
      });
    },
    terminalReservations,
    async charge(tenant, tokens) {
      const reserved = await this.reserve(tenant, tokens);
      if (!reserved.ok) return;
      await this.settle(reserved.reservation);
    },
  };
}

const UTC_DAY_SQL = `(now() AT TIME ZONE 'UTC')::date`;

export class BudgetWriteError extends Error {
  readonly phase: "checkout" | "query";
  readonly sqlstate?: string;
  readonly connectionCode?: string;

  constructor(phase: "checkout" | "query", cause: unknown) {
    super("Pubchi budget write failed", { cause });
    this.phase = phase;
    if (!(cause instanceof Error) || !("code" in cause) || typeof cause.code !== "string") return;
    if (cause instanceof pg.DatabaseError && /^[0-9A-Z]{5}$/.test(cause.code)) {
      this.sqlstate = cause.code;
    } else if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND"].includes(cause.code)) {
      this.connectionCode = cause.code;
    }
  }
}

export function postgresTokenBudget(
  pool: Pick<pg.Pool, "query"> & Partial<Pick<pg.Pool, "connect">>,
  opts: { dailyCeiling: number; perRequestCap: number; signerDailyCeiling?: number },
): TokenBudget {
  // HTTP owns the reservation until finalization. Only the issuing budget
  // accepts its original or resized handle. Keep terminal state for as long as
  // either is reachable, without a fixed-size replay window or retained IDs.
  type State = {
    p: Promise<unknown>;
    current: BudgetReservation;
    phase: "reserved" | "resized" | "terminal" | "uncertain";
  };
  const issued = new WeakMap<BudgetReservation, State>();
  function issue(reservation: BudgetReservation): BudgetReservation {
    issued.set(reservation, { p: Promise.resolve(), current: reservation, phase: "reserved" });
    return Object.freeze(reservation);
  }
  function serialized<T>(reservation: BudgetReservation, fn: (state: State) => Promise<T>): Promise<T> {
    const state = issued.get(reservation);
    if (!state) return Promise.reject(new Error("Unknown Pubchi budget reservation"));
    return withLock(state, async () => {
      if (state.phase === "uncertain") throw new Error("Pubchi budget write has unknown outcome");
      try {
        return await fn(state);
      } catch (error) {
        // Checkout failed before any statement could have reached Postgres.
        if (error instanceof BudgetWriteError && error.phase === "checkout") throw error;
        // Each write is one statement. A rejection leaves the reservation refundable,
        // but a lost acknowledgement can follow a commit. Replaying that write
        // could erase another request's spend.
        const code = error instanceof BudgetWriteError ? error.sqlstate : undefined;
        const unknownOutcome =
          !code ||
          code.startsWith("08") ||
          code === "40003" ||
          code.startsWith("57P") ||
          code.startsWith("58") ||
          code.startsWith("XX");
        if (unknownOutcome) state.phase = "uncertain";
        throw error;
      }
    });
  }
  async function write(sql: string, params: unknown[]) {
    let client: pg.PoolClient | undefined;
    try {
      client = await pool.connect?.();
    } catch (error) {
      throw new BudgetWriteError("checkout", error);
    }
    // Like pool.query, handle socket errors while we own the client and
    // discard broken connections. Query-only adapters skip checkout.
    let discard = false;
    const onError = () => {
      discard = true;
    };
    client?.on("error", onError);
    try {
      await (client ?? pool).query(sql, params);
    } catch (error) {
      discard = true;
      throw new BudgetWriteError("query", error);
    } finally {
      client?.off("error", onError);
      client?.release(discard);
    }
  }
  async function release(reservation: BudgetReservation, tokens: number) {
    if (tokens <= 0) return;
    const keys = reservation.signerKey ? [reservation.key, reservation.signerKey] : [reservation.key];
    // Match reserve()'s owner-then-signer lock order regardless of heap order.
    // The owner key is a strict prefix of the signer key under C collation.
    await write(
      `WITH locked AS MATERIALIZED (
         SELECT mention_key, utc_day FROM pubchi_budget_day
         WHERE mention_key = ANY($1::text[]) AND utc_day = $3
         ORDER BY mention_key COLLATE "C" FOR UPDATE
       )
       UPDATE pubchi_budget_day AS budget
       SET reserved = GREATEST(0, budget.reserved - $2)
       FROM locked
       WHERE budget.mention_key = locked.mention_key AND budget.utc_day = locked.utc_day`,
      [keys, tokens, reservation.utcDay],
    );
  }
  return {
    async check(tenant) {
      const key = ownerBudgetKey(tenant.owner);
      const r = await pool.query<{ reserved: string | null }>(
        `SELECT reserved::text AS reserved FROM pubchi_budget_day
         WHERE mention_key = $1 AND utc_day = ${UTC_DAY_SQL}`,
        [key],
      );
      const used = r.rows[0]?.reserved ? parseInt(r.rows[0].reserved, 10) : 0;
      if (!Number.isFinite(used) || used >= opts.dailyCeiling) return { ok: false, code: "BUDGET_EXCEEDED" };
      if (used + opts.perRequestCap > opts.dailyCeiling) return { ok: false, code: "BUDGET_EXCEEDED" };
      return { ok: true };
    },
    async reserve(tenant, tokens, signer) {
      const add = clampCharge(tokens, opts.perRequestCap);
      const key = ownerBudgetKey(tenant.owner);
      const signerKey = signer ? signerBudgetKey(tenant.owner, signer) : undefined;
      if (add <= 0) {
        const day = await pool.query<{ utc_day: string }>(`SELECT ${UTC_DAY_SQL}::text AS utc_day`);
        return {
          ok: true,
          reservation: issue({
            id: randomUUID(),
            key,
            signerKey,
            tokens: 0,
            owner: tenant.owner,
            utcDay: day.rows[0].utc_day,
          }),
        };
      }
      const client = signerKey && pool.connect ? await pool.connect() : undefined;
      const db = client ?? pool;
      let discard = false;
      let committing = false;
      try {
        if (client) await client.query("BEGIN");
        const r = await db.query<{ reserved: string; utc_day: string }>(
          `INSERT INTO pubchi_budget_day (mention_key, utc_day, reserved)
           SELECT $1, ${UTC_DAY_SQL}, $2::bigint
           WHERE $2::bigint <= $3::bigint
           ON CONFLICT (mention_key, utc_day) DO UPDATE
           SET reserved = pubchi_budget_day.reserved + EXCLUDED.reserved
           WHERE pubchi_budget_day.reserved + EXCLUDED.reserved <= $3
           RETURNING reserved::text AS reserved, utc_day::text AS utc_day`,
          [key, add, opts.dailyCeiling],
        );
        if (r.rows.length !== 1) {
          if (client) await client.query("ROLLBACK");
          return { ok: false, code: "BUDGET_EXCEEDED" };
        }
        if (signerKey) {
          const signerLimit = opts.signerDailyCeiling ?? opts.dailyCeiling;
          const signerResult = await db.query(
            `INSERT INTO pubchi_budget_day (mention_key, utc_day, reserved)
             SELECT $1, ${UTC_DAY_SQL}, $2::bigint
             WHERE $2::bigint <= $3::bigint
             ON CONFLICT (mention_key, utc_day) DO UPDATE
             SET reserved = pubchi_budget_day.reserved + EXCLUDED.reserved
             WHERE pubchi_budget_day.reserved + EXCLUDED.reserved <= $3
             RETURNING reserved`,
            [signerKey, add, signerLimit],
          );
          if (signerResult.rows.length !== 1) {
            if (client) await client.query("ROLLBACK");
            else {
              await db.query(
                `UPDATE pubchi_budget_day SET reserved = GREATEST(0, reserved - $2)
                 WHERE mention_key = $1 AND utc_day = $3`,
                [key, add, r.rows[0].utc_day],
              );
            }
            return { ok: false, code: "BUDGET_EXCEEDED" };
          }
        }
        if (client) {
          committing = true;
          await client.query("COMMIT");
        }
        return {
          ok: true,
          reservation: issue({
            id: randomUUID(),
            key,
            signerKey,
            tokens: add,
            owner: tenant.owner,
            utcDay: r.rows[0].utc_day,
          }),
        };
      } catch (error) {
        if (client && committing) {
          // The reservation may have landed. Releasing tokens that did not would
          // erase another request's spend, so the request fails and the tokens
          // stay reserved for the day.
          discard = true;
        } else if (client) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // The reservation failure stays authoritative; closing the session rolls it back.
            discard = true;
          }
        }
        throw error;
      } finally {
        client?.release(discard);
      }
    },
    settle(reservation) {
      return serialized(reservation, async (state) => {
        if (state.phase === "terminal") return;
        const { current } = state;
        if (current.tokens > 0) {
          await write(
            `INSERT INTO token_usage (mention_key, public_key, phase, provider, model, input_tokens, output_tokens, total_tokens, created_at)
             VALUES ($1, $2, 'pubchi', 'pubchi', 'pubchi', NULL, NULL, $3, $4::timestamptz)`,
            [current.key, current.owner, current.tokens, `${current.utcDay}T00:00:00.000Z`],
          );
        }
        state.phase = "terminal";
      });
    },
    resize(reservation, tokens) {
      return serialized(reservation, async (state) => {
        if (state.phase !== "reserved") return state.current;
        const next = Math.max(0, Math.min(reservation.tokens, Math.floor(tokens)));
        await release(reservation, reservation.tokens - next);
        state.current = Object.freeze({ ...reservation, tokens: next });
        state.phase = "resized";
        issued.set(state.current, state);
        return state.current;
      });
    },
    refund(reservation) {
      return serialized(reservation, async (state) => {
        if (state.phase === "terminal") return;
        const { current } = state;
        await release(current, current.tokens);
        state.phase = "terminal";
        state.current = Object.freeze({ ...current, tokens: 0 });
        issued.set(state.current, state);
      });
    },
    async charge(tenant, tokens) {
      const reserved = await this.reserve(tenant, tokens);
      if (!reserved.ok) return;
      await this.settle(reserved.reservation);
    },
  };
}

export function memoryTokenBucket(opts: { ratePerSec: number; burst: number }): TokenBucket {
  const state = new Map<string, { tokens: number; updated: number }>();
  return {
    take(tenant) {
      const key = ownerBudgetKey(tenant.owner);
      const now = Date.now();
      let s = state.get(key);
      if (!s) {
        s = { tokens: opts.burst, updated: now };
        state.set(key, s);
      }
      const elapsed = (now - s.updated) / 1000;
      s.tokens = Math.min(opts.burst, s.tokens + elapsed * opts.ratePerSec);
      s.updated = now;
      if (s.tokens < 1) return false;
      s.tokens -= 1;
      return true;
    },
  };
}
