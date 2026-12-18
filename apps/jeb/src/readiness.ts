import type { AddressInfo } from "node:net";
import { z } from "zod";
import { fetchJson } from "@pubky/bot-kit/http";

type Details = Record<string, unknown>;
export type HealthDetails = (readiness?: boolean) => Details | Promise<Details>;
const role = z.enum(["ingest", "reason", "publish"]);
export type Role = z.infer<typeof role>;
const status = z.enum([
  "ready",
  "starting",
  "paused",
  "stale",
  "unavailable",
  "database",
  "publisher_auth",
  "writer_epoch",
  "held_publishes",
]);
type Status = z.infer<typeof status>;
type Report = { ok: boolean; roles: Partial<Record<Role, Status>> };
const workerReport = z.object({ ok: z.boolean(), roles: z.partialRecord(role, status) });

function evaluate(worker: Role, details: Details, lastPoll: number | null): Status {
  if (details.paused === true) return "paused";
  if (worker === "publish") {
    if (details.publisher_auth !== "ok") return "publisher_auth";
    if (details.writer_epoch !== "confirmed") return "writer_epoch";
    // Counting held rows also proves we can still query the publisher database.
    const held = details.held_publishes;
    if (typeof held !== "number" || !Number.isSafeInteger(held) || held < 0) return "database";
    if (held > 0) return "held_publishes";
  } else if (details.database !== true) return "database";
  if (lastPoll === null) return "starting";
  const age = Date.now() - lastPoll;
  const value = worker === "ingest" ? process.env.JEB_MAX_POLL_AGE_MS : undefined;
  if (value !== undefined && !/^[1-9][0-9]{0,15}$/.test(value)) return "stale";
  const limit = Number(value ?? 30_000);
  return Number.isSafeInteger(limit) && age >= 0 && age <= limit ? "ready" : "stale";
}

async function peer(address: AddressInfo, worker: "reason" | "publish", signal: AbortSignal): Promise<Status> {
  // Use the actual listener, never the incoming Host header. Wildcards mean loopback.
  const ip = address.address;
  const host = ip === "0.0.0.0" ? "127.0.0.1" : ip === "::" ? "[::1]" : ip.includes(":") ? `[${ip}]` : ip;
  const port = address.port + (worker === "reason" ? 1 : 2);
  try {
    const response = await fetchJson(new URL(`http://${host}:${port}/readyz`), 1_500, undefined, signal);
    const report = workerReport.safeParse(response.body);
    if (!report.success || Object.keys(report.data.roles).length !== 1) return "unavailable";
    const state = report.data.roles[worker];
    if (state === undefined || report.data.ok !== (state === "ready")) return "unavailable";
    return response.status === (report.data.ok ? 200 : 503) ? state : "unavailable";
  } catch {
    return "unavailable";
  }
}

// Each listener has a fixed pair of sibling ports. Share only pending requests,
// and cancel the outbound fetch when the last interested client disconnects.
function siblingProbe(worker: "reason" | "publish") {
  let pending: { controller: AbortController; result: Promise<Status>; callers: number } | undefined;
  return async (address: AddressInfo, signal?: AbortSignal): Promise<Status> => {
    if (signal?.aborted) return "unavailable";
    if (!pending) {
      const controller = new AbortController();
      const result = peer(address, worker, controller.signal).finally(() => {
        if (pending?.controller === controller) pending = undefined;
      });
      pending = { controller, result, callers: 0 };
    }
    const current = pending;
    current.callers++;
    const onAbort = () => {
      if (--current.callers === 0 && pending === current) {
        pending = undefined;
        current.controller.abort();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await current.result;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

export function createReadiness(lastPoll: () => number | null, extra: HealthDetails, aggregate: boolean, worker: Role) {
  const checkReason = siblingProbe("reason");
  const checkPublish = siblingProbe("publish");

  // Bound probe latency even when the DB pool is stuck. Keep sharing the timed-out
  // result until the underlying query settles so probes cannot exhaust the pool.
  let pending: Promise<Details | null> | undefined;
  function local(): Promise<Details | null> {
    if (pending) return pending;
    let timer: NodeJS.Timeout;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 1_000);
    });
    const query = Promise.resolve()
      .then(() => extra(true))
      .catch(() => null);
    pending = Promise.race([query, deadline]);
    void query.then(() => {
      clearTimeout(timer);
      pending = undefined;
    });
    return pending;
  }

  return async (address: AddressInfo, signal?: AbortSignal): Promise<Report> => {
    if (aggregate) {
      const [details, reason, publish] = await Promise.all([
        local(),
        checkReason(address, signal),
        checkPublish(address, signal),
      ]);
      const ingest = details?.role === "ingest" ? evaluate("ingest", details, lastPoll()) : "unavailable";
      const roles = { ingest, reason, publish };
      return { ok: Object.values(roles).every((state) => state === "ready"), roles };
    }
    const details = await local();
    const state = details?.role === worker ? evaluate(worker, details, lastPoll()) : "unavailable";
    return { ok: state === "ready", roles: { [worker]: state } };
  };
}
