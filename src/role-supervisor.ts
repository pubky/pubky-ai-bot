import type { ChildProcess } from "node:child_process";
import { flushLog, log } from "./log.js";
import { awaitWithGrace, SHUTDOWN_GRACE_MS } from "./shutdown.js";

type WatchRole = (role: "ingest" | "reason" | "publish", child: ChildProcess) => void;

/** The three roles form one service. The first unexpected exit stops the whole group. */
export async function superviseRoles(
  start: (watch: WatchRole) => void,
  graceMs = SHUTDOWN_GRACE_MS,
): Promise<0 | 1> {
  const running = new Set<ChildProcess>();
  let finish!: (code: 0 | 1) => void;
  const stopped = new Promise<0 | 1>((resolve) => { finish = resolve; });
  let stopping = false;
  function stop(failure?: { role?: string; code?: number | string | null; signal?: NodeJS.Signals | null }) {
    if (stopping) return;
    stopping = true;
    if (failure) log.error(failure, "role failed, stopping all children");
    finish(failure ? 1 : 0);
  }
  const onSignal = () => stop();
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  try {
    try {
      start((role, child) => {
        running.add(child);
        child.once("exit", (code, signal) => {
          running.delete(child);
          stop({ role, code, signal });
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          // Failed spawns have no process to signal and may never emit exit.
          if (child.pid === undefined) running.delete(child);
          stop({ role, code: error.code ?? error.name });
        });
      });
    } catch (error) {
      // A synchronous spawn failure can leave earlier roles running.
      stop({ code: error instanceof Error ? error.name : "startup" });
    }

    const exitCode = await stopped;
    const drained = Promise.all([...running].map((child) =>
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
    ));
    for (const child of running) child.kill("SIGTERM");
    await awaitWithGrace(drained, graceMs);
    if (running.size) {
      for (const child of running) child.kill("SIGKILL");
      // Give Node a bounded chance to reap the children before main exits.
      await awaitWithGrace(drained, 1_000);
    }
    await awaitWithGrace(flushLog(), 1_000);
    return exitCode;
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
}
