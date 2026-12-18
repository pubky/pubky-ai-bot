import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { log } from "./log.js";
import { superviseRoles } from "./role-supervisor.js";

function worker(script = "setTimeout(() => {}, 5000)") {
  return spawn(process.execPath, ["-e", script], { stdio: "ignore", env: {} });
}

describe("all-role supervisor", () => {
  it.each([
    ["clean exit", () => worker("process.exit(0)")],
    ["nonzero exit", () => worker("process.exit(7)")],
    ["signal", () => worker("process.kill(process.pid, 'SIGKILL')")],
    ["spawn error", () => spawn("/nonexistent/jeb-role", [], { stdio: "ignore" })],
    [
      "startup exception",
      () => {
        throw new Error("could not spawn");
      },
    ],
  ] as const)("fails and stops the other roles on an unexpected %s", async (_, failedRole) => {
    const ingest = worker();
    const publish = worker();
    const result = await superviseRoles((watch) => {
      watch("ingest", ingest);
      watch("publish", publish);
      watch("reason", failedRole());
    });
    expect(result).toBe(1);
    expect(ingest.signalCode).toBe("SIGTERM");
    expect(publish.signalCode).toBe("SIGTERM");
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "handles repeated %s shutdown without reporting a failure",
    async (signal) => {
      const existing = process.listeners(signal);
      const child = worker();
      const kill = vi.spyOn(child, "kill");
      const result = superviseRoles((watch) => watch("publish", child));
      // Invoke only the supervisor's listener, leaving Vitest's own signal handlers alone.
      const stop = process.listeners(signal).find((listener) => !existing.includes(listener))!;
      stop(signal);
      stop(signal);
      expect(await result).toBe(0);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(child.signalCode).toBe("SIGTERM");
      expect(process.listeners(signal)).toEqual(existing);
    },
  );

  it("flushes the parent log before reporting a startup failure", async () => {
    const flush = vi.spyOn(log, "flush");
    try {
      expect(
        await superviseRoles(() => {
          throw new Error("spawn failed");
        }),
      ).toBe(1);
      expect(flush).toHaveBeenCalledOnce();
    } finally {
      flush.mockRestore();
    }
  });

  it("escalates to SIGKILL only for roles still running after the grace period", async () => {
    const stubborn = worker();
    const signal = stubborn.kill.bind(stubborn);
    const kill = vi.spyOn(stubborn, "kill").mockImplementation((name) => (name === "SIGTERM" ? true : signal(name)));
    const exited = vi.fn<(code: number | null, signal: NodeJS.Signals | null) => void>();
    stubborn.once("exit", exited);
    const result = await superviseRoles((watch) => {
      watch("ingest", stubborn);
      watch("reason", worker("process.exit(1)"));
    }, 20);
    expect(exited).toHaveBeenCalledOnce();
    expect(result).toBe(1);
    expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(stubborn.signalCode).toBe("SIGKILL");
  });
});
