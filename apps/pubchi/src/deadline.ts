/** Abort cooperative work and bound the wait even for clients that ignore cancellation. */
export async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const error = new DOMException("Pubchi request deadline exceeded", "TimeoutError");
  if (ms < 1) throw error;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(error);
      controller.abort(error);
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Remaining ask-path wall, same formula as `ask.ts` (`started + tenant.budgets.per_request_wall_clock_ms`). */
export function remainingAskWallMs(deadlineAt: number, now = performance.now()): number {
  return Math.max(0, Math.floor(deadlineAt - now));
}
