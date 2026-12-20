import { log } from "../log.js";
import type { ScoutClientConfig } from "./scout-config.js";

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

export function scoutBreakerLimits(failures?: string, windowMs?: string, cooldownMs?: string) {
  return {
    failures: positiveInt(failures, 5),
    windowMs: positiveInt(windowMs, 60_000),
    cooldownMs: positiveInt(cooldownMs, 60_000),
  };
}

const DEFAULT_LIMITS = scoutBreakerLimits();

/** Error-rate circuit breaker. State is per instance so tests cannot share it. */
export class ScoutCircuitBreaker {
  private failures: number[] = [];
  private openUntil = 0;
  private open = false;

  constructor(private readonly now: () => number = Date.now) {}

  reset(): void {
    this.failures = [];
    this.openUntil = 0;
    this.open = false;
  }

  /** True when the breaker is open (do not call Scout). */
  blocked(): boolean {
    const t = this.now();
    if (this.openUntil > 0 && t >= this.openUntil) {
      this.openUntil = 0;
      this.failures = [];
      if (this.open) {
        this.open = false;
        log.info({ event: "scout_breaker_closed" }, "scout circuit breaker closed");
      }
    }
    return this.openUntil > t;
  }

  noteOutcome(ok: boolean, limits = DEFAULT_LIMITS): void {
    const t = this.now();
    if (ok) {
      this.failures = [];
      if (this.open && t >= this.openUntil) {
        this.open = false;
        this.openUntil = 0;
        log.info({ event: "scout_breaker_closed" }, "scout circuit breaker closed");
      }
      return;
    }
    const { failures, windowMs, cooldownMs } = limits;
    this.failures.push(t);
    this.failures = this.failures.filter((ts) => t - ts <= windowMs);
    if (this.failures.length >= failures && !this.open) {
      this.open = true;
      this.openUntil = t + cooldownMs;
      log.warn(
        { event: "scout_breaker_open", failures: this.failures.length, cooldown_ms: cooldownMs },
        "scout circuit breaker open",
      );
    }
  }
}

const defaultBreaker = new ScoutCircuitBreaker();

export function resetScoutBreakerForTests(): void {
  defaultBreaker.reset();
}

/** True when the error-rate circuit breaker is open (do not call Scout). */
export function scoutBreakerBlocked(): boolean {
  return defaultBreaker.blocked();
}

export function noteScoutOutcome(ok: boolean, limits?: ScoutClientConfig["scoutBreaker"]): void {
  defaultBreaker.noteOutcome(ok, limits);
}
