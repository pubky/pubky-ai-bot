import type { Server } from "node:http";
import { withMention } from "./log.js";
import { mentionKey, postIdentityKey, skipStaleFirstBoot, type Notification } from "./types.js";
import { awaitWithGrace } from "./shutdown.js";
import type { IngestStore, MaintenanceWindow } from "./queue/ingest-store.js";
import { isInMaintenanceWindow } from "./maintenance.js";

export type { IngestStore, CursorState, MaintenanceWindow, MentionStatus, HandledMentionRow } from "./queue/ingest-store.js";

export type IngestConfig = {
  botPk?: string;
  databaseUrl: string;
  nexusUrl: string;
  nexusTimeoutMs: number;
  port?: number;
  bind?: string;
  disabledEnv: boolean;
  maxAgeMinutes: number;
  workStaleMs: number;
  pollMs: number;
  personaSnapshot?: {
    id: string;
    version: string;
    hash: string;
  };
};

export type IngestDeps = {
  createStore: (databaseUrl: string) => IngestStore;
  createNexus: (
    nexusUrl: string,
    timeoutMs: number,
  ) => { notifications(botPk: string, end: number | null): Promise<Notification[]> };
  listenHealth: (
    port: number,
    lastPoll: () => number | null,
    host?: string,
    extra?: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) => Server;
  closeServer: (server: Server | null) => Promise<void>;
  envSwitchOn: (name: "consumption") => boolean;
  /** Consumer persona `global` OR `ingest` switch; checked with the fleet gate. */
  personaIngestBlocked?: (store: IngestStore) => Promise<boolean>;
  assertNoKeyMaterial: () => void;
  incrementMentions: (status: "received") => void;
};

export async function runIngest(cfg: IngestConfig, deps: IngestDeps): Promise<() => Promise<void>> {
  deps.assertNoKeyMaterial();
  const botPk = cfg.botPk;
  if (!botPk) throw new Error("JEB_BOT_PK required for ingest");
  const store = deps.createStore(cfg.databaseUrl);
  await store.migrate();
  const nexus = deps.createNexus(cfg.nexusUrl, cfg.nexusTimeoutMs);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPollAt: number | null = null;
  let pollInFlight: Promise<void> | null = null;
  const health =
    cfg.port && Number.isFinite(cfg.port)
      ? deps.listenHealth(cfg.port, () => lastPollAt, cfg.bind, () => ({ role: "ingest" }))
      : null;

  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(pollOnce, ms);
  };

  const ingestBlocked = async (): Promise<boolean> =>
    cfg.disabledEnv ||
    deps.envSwitchOn("consumption") ||
    (await store.switchOn("consumption")) ||
    (deps.personaIngestBlocked ? await deps.personaIngestBlocked(store) : false);

  const pollOnce = (): void => {
    if (stopped) return;
    pollInFlight = (async () => {
      try {
        if (await ingestBlocked()) {
          return;
        }
        if (!(await store.ping())) {
          return;
        }
        const cur = await store.getCursor(botPk, cfg.nexusUrl);
        // Always verify maintenance_windows is readable BEFORE refreshing
        // lastPollAt so a missing SELECT grant on the ingest DB role fails
        // health freshness instead of looking healthy while skipping polls.
        const maintenanceWindows = store.listMaintenanceWindows
          ? await store.listMaintenanceWindows(botPk, cfg.nexusUrl)
          : [];
        const items = await nexus.notifications(botPk, cur.lastTs > 0 ? cur.lastTs : null);
        const filtered = cur.firstBootDone ? items : skipStaleFirstBoot(items, Date.now(), cfg.maxAgeMinutes);
        filtered.sort((a, b) => b.timestamp - a.timestamp);
        const processed: boolean[] = [];
        for (const n of filtered) {
          if (stopped) break;
          // Items left unprocessed here keep the cursor below them (F-11).
          if (await ingestBlocked()) break;
          processed.push(
            await ingestOne(
              store,
              botPk,
              n,
              cfg.workStaleMs,
              deps.incrementMentions,
              cfg.personaSnapshot,
              maintenanceWindows,
            ),
          );
        }
        // F-11: never advance the cursor past unprocessed items.
        if (stopped) return;
        const maxTs = maxProcessedTs({
          items,
          kept: filtered,
          processed,
          lastTs: cur.lastTs,
          firstBootDone: cur.firstBootDone,
        });
        await store.setCursor(botPk, cfg.nexusUrl, maxTs, true);
        lastPollAt = Date.now();
      } catch {
        /* keep polling; lastPollAt intentionally stays stale on failure */
      }
    })();
    void pollInFlight.then(() => {
      if (!stopped) schedule(cfg.pollMs);
    });
  };

  pollOnce();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await awaitWithGrace(pollInFlight);
    await deps.closeServer(health);
    await store.close();
  };
}

/**
 * Newest timestamp the cursor may advance to (F-11). If any kept item was
 * not processed (e.g. a mid-batch store failure), the cursor stops just
 * below the oldest unprocessed item so the next poll re-fetches it; the
 * handled_mentions claim makes re-processing of newer items idempotent.
 * Items dropped by the first-boot stale filter count as processed (they are
 * intentionally never ingested) and unparseable notifications never block.
 */
export function maxProcessedTs(args: {
  items: Notification[];
  kept: Notification[];
  processed: boolean[];
  lastTs: number;
  firstBootDone: boolean;
}): number {
  const unprocessed = args.kept.filter((_, i) => !args.processed[i]);
  if (unprocessed.length > 0) {
    const oldestUnprocessed = Math.min(...unprocessed.map((n) => n.timestamp));
    return Math.max(args.lastTs, oldestUnprocessed - 1);
  }
  let max = args.lastTs;
  for (const n of args.kept) max = Math.max(max, n.timestamp);
  if (!args.firstBootDone) {
    const kept = new Set(args.kept);
    for (const n of args.items) {
      if (!kept.has(n)) max = Math.max(max, n.timestamp);
    }
  }
  return max;
}

/** Returns false only when the item could not be processed and must be retried (F-11). */
export async function ingestOne(
  store: IngestStore,
  botPk: string,
  n: Notification,
  workStaleMs = 180_000,
  incrementMentions: (status: "received") => void = () => undefined,
  personaSnapshot?: IngestConfig["personaSnapshot"],
  maintenanceWindows: readonly MaintenanceWindow[] = [],
  nowMs?: number,
): Promise<boolean> {
  const parsed = mentionKey(n);
  if (!parsed) return true;
  const key = postIdentityKey(parsed.key);
  if (maintenanceWindows.length > 0 && isInMaintenanceWindow(n, maintenanceWindows, nowMs)) {
    if (!(await store.ping())) return false;
    const lg = withMention(key);
    await store.recordMaintenanceSkip?.(key, parsed.author, botPk, parsed.key);
    lg.info({ event: "maintenance_window_skip" }, "skipped mention from maintenance window");
    return true;
  }
  incrementMentions("received");
  const lg = withMention(key);
  if (!(await store.ping())) return false;
  const existing = await store.get(key);
  if (existing?.status === "published" || existing?.status === "skipped") return true;
  if (!existing || existing.status === "failed") {
    const claimed = await store.claim(key, parsed.author, botPk, parsed.key);
    if (claimed === "historical") {
      lg.info({ event: "historical_persona_mention_ignored" }, "historical Jeb mention already handled");
      return true;
    }
    if (claimed === "exists") {
      await enqueueIfIdle(store, key, parsed, workStaleMs, personaSnapshot);
      return true;
    }
  } else if (existing.status === "processing") {
    await enqueueIfIdle(store, key, parsed, workStaleMs, personaSnapshot);
    return true;
  }
  const inserted = await store.enqueueWork(key, parsed.author, parsed.kind, {
    mentionKey: key,
    ...(personaSnapshot ? { persona: personaSnapshot } : {}),
  });
  if (inserted) lg.info("enqueued");
  return true;
}

async function enqueueIfIdle(
  store: IngestStore,
  key: string,
  parsed: { key: string; author: string; kind: string },
  workStaleMs: number,
  personaSnapshot?: IngestConfig["personaSnapshot"],
): Promise<void> {
  if ((await store.hasActiveWork(key, workStaleMs)) || (await store.hasActivePublish(key))) return;
  await store.enqueueWork(key, parsed.author, parsed.kind, {
    mentionKey: key,
    ...(personaSnapshot ? { persona: personaSnapshot } : {}),
  });
}
