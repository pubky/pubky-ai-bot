import type { Server } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { log, withMention } from "@pubky/bot-kit/log";
import { mentionKey, postIdentityKey, skipStaleFirstBoot, type Notification } from "@pubky/bot-kit/types";
import { awaitWithGrace } from "@pubky/bot-kit/shutdown";
import type { CursorState, IngestStore, MaintenanceWindow } from "./queue/ingest-store.js";
import { isInMaintenanceWindow, type NotificationPageClient } from "./maintenance.js";

export type {
  IngestStore,
  CursorState,
  MaintenanceWindow,
  MentionStatus,
  HandledMentionRow,
} from "./queue/ingest-store.js";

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
  createNexus: (nexusUrl: string, timeoutMs: number) => NotificationPageClient;
  listenHealth: (
    port: number,
    lastPoll: () => number | null,
    host?: string,
    extra?: (readiness?: boolean) => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) => Server;
  closeServer: (server: Server | null) => Promise<void>;
  envSwitchOn: (name: "consumption") => boolean;
  /** Consumer persona `global` OR `ingest` switch; checked with the fleet gate. */
  personaIngestBlocked?: (store: IngestStore) => Promise<boolean>;
  assertNoKeyMaterial: () => void;
  incrementMentions: (status: "received") => void;
};

const PAGE_SIZE = 100;
const MAX_PAGES = 20;
// Only report known error codes. Raw transport and database errors can contain private data.
const NOTIFICATION_ERROR =
  /^notifications_(?:invalid_entry_at_\d{1,3}|invalid_response_not_array|http_\d{3}|page_boundary_changed|invalid_range|page_overflow)$/;

type ScanProgress = {
  lastTs: number;
  newestTs: number;
  boundary: Notification;
  skip: number;
};

// A retry can replay the same prefix before a failing page. Nexus returns
// newest first, so an older boundary or a deeper tie represents progress.
function advancedPast(next: ScanProgress, previous?: ScanProgress): boolean {
  if (!previous || previous.lastTs !== next.lastTs) return true;
  if (next.boundary.timestamp === previous.boundary.timestamp) return next.skip > previous.skip;
  return next.boundary.timestamp < previous.boundary.timestamp;
}

/** Limit memory and requests per tick. Only the final batch can advance the durable cursor. */
async function readIngestBatch(
  nexus: NotificationPageClient,
  botPk: string,
  cursor: CursorState,
  progress: ScanProgress | undefined,
  maxAgeMinutes: number,
  shouldStop: () => Promise<boolean>,
): Promise<{ items: Notification[]; kept: Notification[]; next?: ScanProgress } | null> {
  const items: Notification[] = [];
  const kept: Notification[] = [];
  const nowMs = Date.now();
  const end = cursor.lastTs > 0 ? cursor.lastTs : null;
  let boundary = progress?.boundary;
  let skip = progress?.skip ?? 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0 && (await shouldStop())) return null;
    // Nexus returns newest first, both bounds inclusive. Overlap the last
    // record and skip only its preceding ties, so newer arrivals cannot shift
    // the offset. If the boundary moved, retry from the saved cursor.
    const batch = await nexus.notificationsStrict(botPk, end, PAGE_SIZE, { start: boundary?.timestamp, skip });
    if (batch.length > PAGE_SIZE) throw new Error("notifications_page_overflow");
    if (boundary && !isDeepStrictEqual(batch[0], boundary)) {
      throw new Error("notifications_page_boundary_changed");
    }
    const fresh = boundary ? batch.slice(1) : batch;
    for (const item of fresh) {
      const { timestamp } = item;
      if (
        !Number.isSafeInteger(timestamp) ||
        timestamp < cursor.lastTs ||
        (boundary && timestamp > boundary.timestamp)
      ) {
        throw new Error("notifications_invalid_range");
      }
      skip = timestamp === boundary?.timestamp ? skip + 1 : 0;
      boundary = item;
    }
    items.push(...fresh);
    const eligible = cursor.firstBootDone ? fresh : skipStaleFirstBoot(fresh, nowMs, maxAgeMinutes);
    kept.push(...eligible);
    // Once the first-boot age cutoff is crossed, every older page is stale.
    if (batch.length < PAGE_SIZE || eligible.length < fresh.length) return { items, kept };
  }
  return {
    items,
    kept,
    next: {
      lastTs: cursor.lastTs,
      newestTs: progress?.newestTs ?? items[0].timestamp,
      boundary: items[items.length - 1],
      skip,
    },
  };
}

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
  let paused = false;
  let progress: ScanProgress | undefined;
  let furthestBatch: ScanProgress | undefined;
  let pollInFlight: Promise<void> | null = null;
  const health =
    cfg.port && Number.isFinite(cfg.port)
      ? deps.listenHealth(
          cfg.port,
          () => (stopped ? null : lastPollAt),
          cfg.bind,
          async (readiness) => {
            const database = readiness ? await store.ping() : undefined;
            return { role: "ingest", paused, database };
          },
        )
      : null;

  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(pollOnce, ms);
  };

  const ingestBlocked = async (): Promise<boolean> => {
    paused =
      cfg.disabledEnv ||
      deps.envSwitchOn("consumption") ||
      (await store.switchOn("consumption")) ||
      (deps.personaIngestBlocked ? await deps.personaIngestBlocked(store) : false);
    // A short pause must still require a successful poll after resume.
    if (paused) lastPollAt = null;
    return paused;
  };

  const pollOnce = (): void => {
    if (stopped) return;
    let nextPollMs = cfg.pollMs;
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
        const previous = progress?.lastTs === cur.lastTs ? progress : undefined;
        // A failure or restart replays from the stored cursor. The durable
        // mention claim deduplicates any work from earlier batches.
        progress = undefined;
        const batch = await readIngestBatch(
          nexus,
          botPk,
          cur,
          previous,
          cfg.maxAgeMinutes,
          async () => stopped || ingestBlocked(),
        );
        if (!batch) return;
        const { items, kept } = batch;
        const processed: boolean[] = [];
        for (const n of kept) {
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
              undefined,
              cur.firstBootDone ? cur.lastTs : undefined,
            ),
          );
        }
        // F-11: never advance the cursor past unprocessed items.
        if (stopped) return;
        const complete = kept.length === processed.length && processed.every(Boolean);
        if (batch.next) {
          if (complete) {
            progress = batch.next;
            if (advancedPast(progress, furthestBatch)) {
              furthestBatch = progress;
              lastPollAt = Date.now();
            }
            // Yield to shutdown and recheck all pause switches before continuing.
            nextPollMs = 1;
          }
          return;
        }
        const maxTs = maxProcessedTs({
          items,
          kept,
          processed,
          lastTs: cur.lastTs,
          firstBootDone: cur.firstBootDone,
        });
        const nextTs = previous && complete ? previous.newestTs : maxTs;
        await store.setCursor(botPk, cfg.nexusUrl, nextTs, true);
        if (complete) {
          furthestBatch = undefined;
          lastPollAt = Date.now();
        }
      } catch (error) {
        const reason = error instanceof Error && NOTIFICATION_ERROR.test(error.message) ? error.message : "unknown";
        log.warn({ event: "ingest_poll_failed", reason }, "ingest poll failed, will retry");
      }
    })();
    void pollInFlight.then(() => {
      if (!stopped) schedule(nextPollMs);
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
  // Nexus includes the cursor itself. Only move past a timestamp when
  // every item there is stale, so peers of a fresh mention stay eligible.
  if (!args.firstBootDone && args.kept.length === 0) {
    for (const n of args.items) max = Math.max(max, n.timestamp + 1);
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
  cursorTs?: number,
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
  // The inclusive boundary can replay indefinitely. Only a newer delivery
  // (or an explicit operator requeue) should reset an exhausted attempt budget.
  if (existing?.status === "failed" && n.timestamp === cursorTs) return true;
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
