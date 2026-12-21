import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { runKnowledgeIngest } from "../../apps/jeb/src/knowledge/run-ingest.js";

type IngestResult = Awaited<ReturnType<typeof runKnowledgeIngest>>;

const argv = process.argv;
const exitCode = process.exitCode;

function report(unavailable: number) {
  return {
    wall_ms: 1,
    ingest: {
      sources: 1,
      documents: 0,
      chunks: 0,
      skippedUnchanged: 0,
      skippedMissingLocal: 0,
      refused: 0,
      deleted: 0,
      unavailable,
      refusedByRule: {},
    },
    db: { sources: 1, documents: 1, chunks: 1, refusals: 0, refusal_rules: {}, size_bytes: 1 },
  };
}

const outcomes: Array<[string, IngestResult, number]> = [
  ["a complete run", { ok: true, report: report(0), exitCode: 0 }, 0],
  ["a run with unavailable content", { ok: true, report: report(1), exitCode: 2 }, 2],
  ["a failed run", { ok: false, error: "boom" }, 1],
];

// Stands in for the real ingest so only the entry point's own status handling runs.
function mockIngest(result: IngestResult) {
  const run = vi.fn<typeof runKnowledgeIngest>(async () => result);
  vi.doMock("../../apps/jeb/src/knowledge/run-ingest.js", () => ({ runKnowledgeIngest: run }));
  return run;
}

// process.exit must not end the test run, so it throws a marker instead.
function interceptExit() {
  return vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubEnv("DATABASE_URL", "postgres://test@127.0.0.1:1/unused");
  vi.stubEnv("JEB_NEXUS_URL", "https://nexus.example");
  vi.stubEnv("JEB_SCOUT_URL", "https://scout.example");
  vi.stubEnv("JEB_BRAIN", "moonshot");
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.doUnmock("../../apps/jeb/src/knowledge/run-ingest.js");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(outcomes)("jeb --role ingest-knowledge exits for %s with the run's status", async (_name, result, status) => {
  const run = mockIngest(result);
  const exit = interceptExit();
  process.argv = [process.execPath, "jeb-main.js", "--role", "ingest-knowledge", "--full"];
  await expect(import("../../apps/jeb/src/jeb-main.js")).rejects.toThrow(`exit ${status}`);
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ full: true }));
  expect(exit).toHaveBeenCalledExactlyOnceWith(status);
});

it.each(outcomes)("npm run ingest ends %s with the run's status", async (_name, result, status) => {
  const run = mockIngest(result);
  const exit = interceptExit();
  process.argv = [process.execPath, "ingest.ts", "--source", "docs"];
  // A failed run calls process.exit. Any other run sets process.exitCode and returns.
  await import("../../scripts/ingest.js").catch((e: unknown) => {
    if (!(e instanceof Error) || !e.message.startsWith("exit ")) throw e;
  });
  const ended = exit.mock.calls.length > 0 ? exit.mock.calls[0][0] : process.exitCode;
  expect(ended).toBe(status);
  expect(exit.mock.calls.length).toBeLessThanOrEqual(1);
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ full: false, sourceFilter: "docs" }));
});
