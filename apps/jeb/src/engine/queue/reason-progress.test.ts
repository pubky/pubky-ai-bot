import { afterEach, expect, it, vi } from "vitest";
import { runReasonLoop, type WorkStore } from "./reason-loop.js";

afterEach(() => {
  vi.useRealTimers();
});

it("reports idle and paused reason ticks only after all polling steps succeed", async () => {
  vi.useFakeTimers();
  const onTickSuccess = vi.fn<(paused: boolean) => void>();
  const shouldClaim = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const claimWork = vi.fn<WorkStore["claimWork"]>().mockResolvedValue(null);
  const reapStaleWork = vi.fn<WorkStore["reapStaleWork"]>().mockResolvedValue({
    requeued: 0,
    failed: 0,
    exhaustedKeys: [],
  });
  const stop = await runReasonLoop({
    store: {
      claimWork,
      reapStaleWork,
      listStaleProcessingMentions: async () => [],
      finishWork: vi.fn<WorkStore["finishWork"]>(),
      retryWork: vi.fn<WorkStore["retryWork"]>(),
      heartbeatWork: vi.fn<WorkStore["heartbeatWork"]>(),
      mark: vi.fn<WorkStore["mark"]>(),
    },
    handle: async () => ({ status: "complete" }),
    workStaleMs: 60_000,
    workMaxAttempts: 3,
    concurrency: 1,
    pollMs: 100,
    idleMaxMs: 100,
    reapIntervalMs: 200,
    shouldClaim,
    onTickSuccess,
  });
  try {
    expect(onTickSuccess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(onTickSuccess).toHaveBeenCalledExactlyOnceWith(false);

    shouldClaim.mockResolvedValueOnce(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(onTickSuccess).toHaveBeenLastCalledWith(true);
    expect(claimWork).toHaveBeenCalledTimes(1);

    reapStaleWork.mockRejectedValueOnce(new Error("reap failed"));
    await vi.advanceTimersByTimeAsync(100);
    shouldClaim.mockRejectedValueOnce(new Error("switch read failed"));
    await vi.advanceTimersByTimeAsync(100);
    claimWork.mockRejectedValueOnce(new Error("claim failed"));
    await vi.advanceTimersByTimeAsync(100);
    expect(onTickSuccess).toHaveBeenCalledTimes(2);
    expect(claimWork).toHaveBeenCalledTimes(2);

    claimWork.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(null), 60_000)));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTickSuccess).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(onTickSuccess).toHaveBeenCalledTimes(3);
    expect(onTickSuccess).toHaveBeenLastCalledWith(false);
  } finally {
    await stop();
  }
});
