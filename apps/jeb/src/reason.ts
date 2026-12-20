import type { Config } from "./config.js";
import { asChainPost, ancestorsNewestFirst, type ChainPost } from "./context.js";
import { Store } from "./db.js";
import { closeServer, listenAdmin, listenHealth } from "./health.js";
import { InjectionDetector } from "./injection-detector.js";
import { assertNoKeyMaterial } from "./keys.js";
import { log, withMention } from "./log.js";
import { metrics } from "./metrics.js";
import { emitImageEvent } from "./image-observability.js";
import { answerMention } from "./answer.js";
import { classifyAnswerFailure, inferFallbackContext, isAbortError, queueFallbackReply } from "./fallback.js";
import { delay, jebModelRouting } from "./model.js";
import { isModelFailureSettled } from "@pubky/bot-kit/brain";
import { Nexus, walkAncestors } from "./nexus.js";
import { composeReplyTags, enqueueAnsweredArtifactTags, interactionTargetUris } from "./tags-propose.js";
import {
  affordableAnswerBudget,
  authorBlocked,
  blacklistDenied,
  botLoopInChain,
  botRepliesInChain,
  budgetExceeded,
  conversationDecision,
  isAddressedTurn,
  isNotifiedSkip,
  jebTurnsWithAsker,
  rateLimited,
  replierIsAutomated,
  type SkipReason,
} from "./policy.js";
import { classifyOptoutRequest, queueOptoutConfirm } from "./optout.js";
import { scanOutboundText } from "./outbound-gate.js";
import { SECRET_DECLINE_REPLY } from "./secret-scrub.js";
import { queueSkipNotice } from "./skip-notice.js";
import { envSwitchOn } from "./switches.js";
import { skipEmbeddingWarmup, warmLocalEmbeddings } from "./knowledge/embed.js";
import { policyLimitsFromEnv, policySummary } from "./policy-summary.js";
import { decideQuotaNotice, quotaNoticeSentence } from "./quota-notice.js";
import { parsePostUri, postIdentityKey, samePost } from "./types.js";
import { cleanStaleVisualReservations, settleTextTokens, settleVisualTokens } from "./visual-token-reservation.js";
import { ScoutWriteCanary } from "./scout/canary.js";
import { runReasonLoop, type WorkItem, type WorkOutcome, type WorkStore } from "./engine/queue/reason-loop.js";
import { persistFeedbackFromMention, startWeeklyLoop } from "./weekly/index.js";
import { countStaleWeeklyQueued, lastSkippedWeeklyBySeries, listTrackedProjectsSafe } from "./weekly/store.js";
import { JEB_PUBKY } from "./weekly/types.js";
import { startOfZonedDay } from "./weekly/week-key.js";
import {
  loadRuntimePersona,
  matchesPersonaSnapshot,
  personaSnapshotTrace,
  personaWorkSnapshot,
  type PersonaWorkSnapshot,
  type RuntimePersona,
} from "./personas/runtime.js";
import { createPersonaStageGates } from "./personas/switches.js";

export { runReasonLoop, type WorkItem, type WorkOutcome, type WorkStore };

export async function previouslyAnsweredMentions(
  store: Pick<Store, "get">,
  chain: readonly ChainPost[],
  currentMentionUri: string,
  botPk: string,
): Promise<Set<string>> {
  const answered = new Set<string>();
  for (const post of chain) {
    if (samePost(post.uri, currentMentionUri) || post.author === botPk) continue;
    const handled = await store.get(postIdentityKey(post.uri));
    if (handled?.status === "published" || handled?.reply_uri) answered.add(post.uri);
  }
  return answered;
}

/** Carry-through only: never used by answering / compose. */
export function replacePostIdFromWorkPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = (payload as { replace_post_id?: unknown }).replace_post_id;
  if (typeof raw !== "string") return null;
  const id = raw.trim().toUpperCase();
  return /^[A-Z0-9]{13}$/.test(id) ? id : null;
}

export function assertWorkPersonaSnapshot(payload: unknown, persona: RuntimePersona): void {
  if (!payload || typeof payload !== "object" || !("persona" in payload)) {
    throw new PersonaSnapshotError("queued work is missing a persona snapshot");
  }
  const value = (payload as { persona?: unknown }).persona;
  if (!value || typeof value !== "object") throw new PersonaSnapshotError("invalid queued persona snapshot");
  if (!matchesPersonaSnapshot(value, persona)) {
    throw new PersonaSnapshotError("queued persona snapshot is unknown or no longer available");
  }
}

/**
 * Every reply the reason worker queues must name the persona that produced
 * it; the model path records one, canned and deterministic replies do not.
 */
export function withPersonaSnapshotTrace(trace: unknown[], snapshot: PersonaWorkSnapshot | undefined): unknown[] {
  if (!snapshot) return trace;
  const recorded = trace.some((item) => item !== null && typeof item === "object" && "persona_snapshot" in item);
  return recorded ? trace : [...personaSnapshotTrace(snapshot), ...trace];
}

export class PersonaSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonaSnapshotError";
  }
}

export async function rejectInvalidPersonaWorkSnapshot(
  store: Pick<Store, "mark">,
  job: { mention_key: string; payload?: unknown },
  persona: RuntimePersona,
): Promise<boolean> {
  try {
    assertWorkPersonaSnapshot(job.payload, persona);
    return false;
  } catch (error) {
    if (!(error instanceof PersonaSnapshotError)) throw error;
    log.warn(
      {
        event: "persona_snapshot_rejected",
        outcome: "invalid",
        persona_id: persona.snapshot.pack.id,
      },
      "work item persona snapshot rejected",
    );
    metrics.incrementActions("answer", "persona_snapshot_invalid");
    await store.mark(job.mention_key, "failed");
    return true;
  }
}

export function createVisualReservationReaper(
  store: Pick<Store, "pool">,
  staleAfterMs: number,
  intervalMs = Math.max(1_000, Math.min(60_000, Math.floor(staleAfterMs / 2))),
): { tick: () => Promise<void>; stop: () => void } {
  let stopped = false;
  let nextAt = 0;
  return {
    tick: async () => {
      const now = Date.now();
      if (stopped || now < nextAt) return;
      nextAt = now + intervalMs;
      try {
        const removed = await cleanStaleVisualReservations(store.pool, staleAfterMs);
        if (removed > 0) log.warn({ removed }, "reaped stale image reservations");
      } catch {
        log.warn({ event: "image_reservation_reaper_failed" }, "image reservation reaper failed");
      }
    },
    stop: () => {
      stopped = true;
    },
  };
}

export async function queueReapedTimeoutFallback(
  store: Store,
  mentionKey: string,
  nexus: Pick<Nexus, "post">,
  persona?: PersonaWorkSnapshot,
): Promise<boolean> {
  const mention = await store.get(mentionKey);
  if (mention?.status !== "processing") return false;
  if (!mention.root_uri && (await store.failExhaustedUnverifiedMention(mentionKey))) return false;
  // A crash between claim and enqueue can leave a source nobody has read.
  const sourceUri = mention.source_uri ?? mentionKey;
  let source;
  try {
    source = await nexus.post(sourceUri, { strict: true });
  } catch {
    // Keep the orphan eligible for the next sweep.
    return false;
  }
  if (!source) {
    await store.mark(mentionKey, "skipped", { skipReason: "post_deleted" });
    return false;
  }
  if (!mention.root_uri) {
    // No policy decision yet. Let the normal worker handle opt-outs, blocked
    // authors, non-addressed replies and all other conversation checks.
    await store.enqueueWork(mentionKey, source.details.author, source.relationships?.replied ? "reply" : "mention", {
      mentionKey,
      ...(persona ? { persona } : {}),
    });
    return false;
  }
  const replacePostId = replacePostIdFromWorkPayload({
    replace_post_id: await store.latestWorkReplacePostId(mentionKey),
  });
  return queueFallbackReply({
    store,
    mentionKey,
    parentUri: source.details.uri,
    reason: "timeout",
    replacePostId,
    persona,
  });
}

export async function runReason(cfg: Config): Promise<() => Promise<void>> {
  assertNoKeyMaterial();
  const botPk = cfg.botPk;
  if (!botPk) throw new Error("JEB_BOT_PK required for reason");
  const persona = loadRuntimePersona(cfg);
  log.info(policySummary({ ...policyLimitsFromEnv(), ...cfg }), "effective policy limits");
  const store = new Store(cfg.databaseUrl);
  await store.migrate();
  const visualReservationTtlMs = Math.max(cfg.answerBudgetMs, cfg.replyDeadlineMs) + 30_000;
  const visualReaper = createVisualReservationReaper(store, visualReservationTtlMs);
  await visualReaper.tick();
  const nexus = new Nexus(cfg.nexusUrl, cfg.nexusTimeoutMs);
  const detector = new InjectionDetector();
  const answerAborts = new Map<string, AbortController>();
  const bind = cfg.bind;
  const canary = new ScoutWriteCanary(cfg, store.pool, () => store.setSwitch("scout", true));
  let canaryTimer: ReturnType<typeof setInterval> | null = null;
  let lastPollAt: number | null = null;
  let paused = false;
  let stopping = false;
  const health =
    cfg.port && Number.isFinite(cfg.port)
      ? listenHealth(
          "reason",
          cfg.port + 1,
          () => (stopping ? null : lastPollAt),
          bind,
          async (readiness) => {
            if (readiness) {
              const database = await store.ping();
              return { role: "reason", paused, database };
            }
            const staleWeeklyQueued = await countStaleWeeklyQueued(
              store.pool,
              startOfZonedDay(new Date(), cfg.weeklyTz),
            ).catch(() => 0);
            const lastSkippedWeekly = await lastSkippedWeeklyBySeries(store.pool).catch(() => ({}));
            return {
              role: "reason",
              paused,
              scoutCanary: canary.snapshot(),
              staleWeeklyQueued,
              lastSkippedWeekly,
              modelRouting: jebModelRouting(cfg),
            };
          },
        )
      : null;
  const admin =
    cfg.adminPort && Number.isFinite(cfg.adminPort)
      ? listenAdmin(cfg.adminPort, cfg.adminToken, store, "127.0.0.1")
      : null;

  const generationBlocked = async () =>
    cfg.disabledEnv || envSwitchOn("generation") || envSwitchOn("global") || (await store.switchOn("generation"));
  const claimBlocked = createPersonaStageGates(store, persona.snapshot.pack.id).generationBlocked(generationBlocked);

  if (!skipEmbeddingWarmup() && (process.env.JEB_EMBED_PROVIDER ?? "local").trim() !== "openai-compatible") {
    try {
      const embedMs = await warmLocalEmbeddings();
      log.info({ embed_ms: embedMs }, `embeddings ready in ${embedMs} ms`);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      log.warn({ err: reason }, `embeddings warm-up failed: ${reason}`);
    }
  }

  if (cfg.scoutCanaryEnabled && process.env.JEB_CONTRACT_MODE !== "1") {
    const tickCanary = () => {
      void canary.run().catch((e) => log.warn({ err: String(e) }, "scout canary tick failed"));
    };
    tickCanary();
    canaryTimer = setInterval(tickCanary, cfg.scoutCanaryIntervalMs);
  }

  const stopWeekly =
    cfg.weeklyEnabled && process.env.JEB_CONTRACT_MODE !== "1" ? startWeeklyLoop(cfg, store, nexus) : () => {};

  // R-01: reap before claiming — a crash between claimWork and finishWork
  // must not wedge the mention. Requeue stale claims up to the retry cap,
  // then recover orphaned mentions through the same policy gate.
  const stopLoop = await runReasonLoop({
    store,
    handle: async (job) => {
      if (await rejectInvalidPersonaWorkSnapshot(store, job, persona)) return { status: "fail" };
      const outcome = await reasonOne(
        cfg,
        store,
        nexus,
        detector,
        botPk,
        job,
        generationBlocked,
        answerAborts,
        persona,
      );
      return outcome ?? { status: "complete" };
    },
    workStaleMs: cfg.workStaleMs,
    workMaxAttempts: cfg.workMaxAttempts,
    concurrency: cfg.reasonConcurrency,
    beforeTick: async () => {
      await visualReaper.tick();
      if (await claimBlocked()) return;
      const deadlineN = await reapDeadlineFallbacks(
        store,
        cfg.replyDeadlineMs,
        answerAborts,
        personaWorkSnapshot(persona),
      );
      if (deadlineN > 0) {
        log.warn({ n: deadlineN }, "reply deadline watchdog queued fallback");
      }
    },
    afterReap: async (reaped, staleMentions) => {
      for (const key of new Set([...reaped.exhaustedKeys, ...staleMentions])) {
        answerAborts.get(key)?.abort();
        await queueReapedTimeoutFallback(store, key, nexus, personaWorkSnapshot(persona));
      }
    },
    shouldClaim: async () => !(await claimBlocked()),
    onTickSuccess: (claimPaused) => {
      lastPollAt = claimPaused ? null : Date.now();
      paused = claimPaused;
    },
    personaId: persona.snapshot.pack.id,
  });
  return async () => {
    stopping = true;
    visualReaper.stop();
    stopWeekly();
    if (canaryTimer) clearInterval(canaryTimer);
    await stopLoop();
    await closeServer(health);
    await closeServer(admin);
    await store.close();
  };
}

export async function reapDeadlineFallbacks(
  store: Store,
  deadlineMs: number,
  aborts: Map<string, AbortController>,
  persona?: PersonaWorkSnapshot,
): Promise<number> {
  const rows = await store.listOverdueUnpublished(deadlineMs);
  let n = 0;
  for (const row of rows) {
    aborts.get(row.mention_key)?.abort();
    const inserted = await queueFallbackReply({
      store,
      mentionKey: row.mention_key,
      parentUri: row.source_uri ?? row.mention_key,
      reason: "timeout",
      replacePostId: replacePostIdFromWorkPayload({ replace_post_id: row.replace_post_id }),
      persona,
    });
    await store.finishWork(row.work_id, "done");
    if (inserted) n += 1;
  }
  return n;
}

export async function reasonOne(
  cfg: Config,
  store: Store,
  nexus: Nexus,
  detector: InjectionDetector,
  botPk: string,
  job: {
    id: number;
    mention_key: string;
    source_uri?: string | null;
    attempts?: number;
    author: string;
    payload?: unknown;
    persona_id?: string;
    persona_version?: string;
    persona_manifest_hash?: string;
    target_bot_pk?: string;
  },
  generationBlocked?: () => Promise<boolean>,
  answerAborts?: Map<string, AbortController>,
  persona?: RuntimePersona,
): Promise<WorkOutcome | void> {
  const lg = withMention(job.mention_key);
  const personaSnapshot = persona ? personaWorkSnapshot(persona) : undefined;
  const gates = createPersonaStageGates(store, persona?.snapshot.pack.id);
  const answerBlocked = gates.generationBlocked(generationBlocked);
  if (persona) {
    assertWorkPersonaSnapshot(job.payload, persona);
    const persisted = [job.persona_id, job.persona_version, job.persona_manifest_hash, job.target_bot_pk];
    if (
      persisted.some((value) => value !== undefined) &&
      (job.persona_id !== persona.snapshot.pack.id ||
        job.persona_version !== persona.snapshot.pack.version ||
        job.persona_manifest_hash !== persona.snapshot.snapshotHash ||
        job.target_bot_pk !== botPk)
    ) {
      throw new Error("persisted work persona snapshot does not match the loaded registry");
    }
  }
  const replacePostId = replacePostIdFromWorkPayload(job.payload);
  let sourceUri = job.source_uri ?? job.mention_key;
  if (job.source_uri && !samePost(sourceUri, job.mention_key)) throw new Error("work item post identity mismatch");
  // The opt-out (and general policy) author is the canonical author segment
  // of the mention's post URI, not the notification-body field the job was
  // enqueued with (audit F-D). A disagreement is logged; the URI author wins.
  let author = job.author;
  try {
    const uriAuthor = parsePostUri(job.mention_key).author;
    if (uriAuthor.toLowerCase() !== author.toLowerCase()) {
      lg.warn(
        { uri_author: uriAuthor, claimed_author: author },
        "notification author disagrees with post URI; using the URI author",
      );
    }
    author = uriAuthor;
  } catch {
    /* mention keys are validated canonical at enqueue; keep the job author */
  }
  const stopTimer = metrics.startActionTimer("answer");
  try {
    const skip = async (reason: SkipReason, extra?: { rootUri?: string }) => {
      const rootUri = extra?.rootUri ?? job.mention_key;
      if (isNotifiedSkip(reason)) {
        // A `requeue --replace` re-answer that ends in a notified skip must
        // NOT overwrite the previously published answer with a skip notice:
        // the notice posts as a new reply and the old reply stays in place.
        if (replacePostId) {
          lg.warn(
            { policy: reason, replace_post_id: replacePostId },
            "requeue --replace ended in a notified skip; leaving the prior reply in place",
          );
        }
        await queueSkipNotice({
          store,
          mentionKey: job.mention_key,
          author: author,
          parentUri: sourceUri,
          reason,
          rootUri,
          persona: personaSnapshot,
        });
      } else {
        await store.mark(job.mention_key, "skipped", { rootUri: extra?.rootUri, skipReason: reason });
      }
      await store.finishWork(job.id, "done");
      lg.info({ policy: reason }, "skip");
    };

    const blocked = authorBlocked(author, botPk, cfg.blocklist);
    if (blocked === "blocklist") {
      await skip("blocklist");
      return;
    }
    if (blocked === "self") {
      await store.mark(job.mention_key, "skipped");
      await store.finishWork(job.id, "done");
      lg.info({ policy: "self" }, "skip");
      return;
    }
    if (await blacklistDenied(store, author, cfg.blocklist)) {
      await skip("blocklist");
      metrics.incrementActions("answer", "blacklisted");
      return;
    }

    const contextStarted = Date.now();
    let view;
    try {
      view = await nexus.post(sourceUri, { strict: true });
    } catch {
      // The queue polls every 40 ms. Back off before handing the item back.
      const attempts = job.attempts ?? 0;
      lg.warn({ attempts }, "could not verify mention source");
      if (attempts < cfg.workMaxAttempts) {
        await delay(Math.min(500 * 2 ** attempts, 5_000));
        return { status: "retry" };
      }
      await store.mark(job.mention_key, "failed");
      return { status: "fail" };
    }
    if (!view) {
      await store.mark(job.mention_key, "skipped", { skipReason: "post_deleted" });
      await store.finishWork(job.id, "done");
      lg.info("missing post");
      return;
    }
    sourceUri = view.details.uri;
    if (view.details.author === botPk) {
      await store.mark(job.mention_key, "skipped");
      await store.finishWork(job.id, "done");
      return;
    }

    // Opt-out / opt-in: before any model call and before policy caps.
    // Only the mention's own body — an empty reply (quote of someone else)
    // is not a request. Addressed turns only (mention of Jeb or reply to Jeb).
    const ownBody = view.details.content.trim();
    const addressedForOptout = isAddressedTurn({
      botPk,
      content: view.details.content,
      mentioned: view.relationships?.mentioned,
      parentUri: view.relationships?.replied,
    });
    const optReq = ownBody && addressedForOptout ? classifyOptoutRequest(view.details.content) : null;
    const alreadyOut = await store.isUserOptedOut(author);
    if (optReq === "opt_out") {
      await store.setUserOptOut(author, view.details.content.slice(0, 500));
      if (alreadyOut) {
        await skip("optout", { rootUri: job.mention_key });
      } else {
        // Like a notified skip (F-5), an opt-out confirm must NOT overwrite
        // the previously published answer on `requeue --replace`: the
        // confirm posts as a new reply, the old reply stays in place.
        if (replacePostId) {
          lg.warn(
            { policy: "optout", replace_post_id: replacePostId },
            "requeue --replace ended in an opt-out confirm; leaving the prior reply in place",
          );
        }
        await queueOptoutConfirm({
          store,
          mentionKey: job.mention_key,
          parentUri: sourceUri,
          kind: "opt_out",
          rootUri: job.mention_key,
          persona: personaSnapshot,
        });
        await store.finishWork(job.id, "done");
        lg.info({ policy: "optout", confirm: true }, "opt-out confirm");
      }
      return;
    }
    if (optReq === "opt_in") {
      if (alreadyOut) {
        await store.setUserOptIn(author);
        if (replacePostId) {
          lg.warn(
            { policy: "optout", replace_post_id: replacePostId },
            "requeue --replace ended in an opt-in confirm; leaving the prior reply in place",
          );
        }
        await queueOptoutConfirm({
          store,
          mentionKey: job.mention_key,
          parentUri: sourceUri,
          kind: "opt_in",
          rootUri: job.mention_key,
          persona: personaSnapshot,
        });
        await store.finishWork(job.id, "done");
        lg.info({ policy: "optout", confirm: true }, "opt-in confirm");
      } else {
        await store.mark(job.mention_key, "skipped", { rootUri: job.mention_key });
        await store.finishWork(job.id, "done");
      }
      return;
    }
    if (alreadyOut) {
      await skip("optout", { rootUri: job.mention_key });
      return;
    }

    // Never continue a conversation with another automated account: the
    // replier's profile declares bot/automation, or it is in JEB_KNOWN_BOTS.
    const replierDetails = await nexus.userDetails(author);
    if (replierIsAutomated(author, replierDetails, cfg.knownBots)) {
      await skip("bot_author");
      metrics.incrementActions("answer", "bot_replier");
      return;
    }

    const walked = await walkAncestors(nexus, view, 25);
    const chainViews = walked.chain;
    const chainPosts: ChainPost[] = [];
    for (const p of chainViews) {
      const u = p.details.author === author ? replierDetails : await nexus.userDetails(p.details.author);
      const raw = asChainPost(p, u);
      const inj = detector.detect(raw.content, { postUri: raw.uri, authorId: raw.author });
      chainPosts.push({ ...raw, content: inj.sanitized });
    }
    const ordered = ancestorsNewestFirst(chainPosts);
    const answeredMentionUris = await previouslyAnsweredMentions(store, chainPosts, job.mention_key, botPk);
    await store.setDebugAncestors(ordered.map((p) => ({ uri: p.uri, createdAt: p.createdAt })));
    let root = postIdentityKey(chainViews[chainViews.length - 1]?.details.uri ?? job.mention_key);
    if (walked.unresolvedParent) {
      root = job.mention_key;
      lg.info({ event: "thread_root_unresolved" }, "thread_root_unresolved");
      log.info({ event: "thread_root_unresolved", mention_key: job.mention_key }, "thread_root_unresolved");
    }
    const contextMs = Date.now() - contextStarted;
    persistFeedbackFromMention({
      cfg,
      store,
      postUri: sourceUri,
      authorPk: author,
      content: chainPosts[0]?.content ?? view.details.content,
    });

    const policyStarted = Date.now();
    const userTurnCap = cfg.maxTurnsPerUserPerThread ?? 6;
    const addressed = isAddressedTurn({
      botPk,
      content: view.details.content,
      mentioned: view.relationships?.mentioned,
      parentUri: view.relationships?.replied,
    });
    const knownBots = cfg.knownBots ?? new Set<string>();
    const isBotAuthor = (pk: string) => pk === botPk || knownBots.has(pk);
    const occupy = replacePostId ? 1 : 0;
    const chainJeb = Math.max(0, botRepliesInChain(chainPosts, botPk) - occupy);
    const chainTurns = Math.max(0, jebTurnsWithAsker(chainPosts, botPk, author) - occupy);
    const hourly = await store.publishedByAuthorLastHour(author);
    const budget = await affordableAnswerBudget(
      store,
      { global: cfg.dailyTokenBudget, user: cfg.userDailyTokenBudget },
      author,
    );
    // Serialize the thread counts and the reservation, never model or network
    // calls. A processing root also authorizes the watchdog to send a fallback.
    const { decision, quotaRule } = await store.withThreadAdmission(root, async (client) => {
      const inThread = await store.publishedInThread(botPk, root, job.mention_key, client);
      const dbTurns = await store.publishedByAuthorInThread(author, root, job.mention_key, client);
      const limits = {
        jebRepliesInThread: Math.max(inThread - occupy, chainJeb),
        maxRepliesPerThread: cfg.maxRepliesPerThread,
        jebTurnsWithAsker: Math.max(dbTurns - occupy, chainTurns),
        maxTurnsPerUserPerThread: userTurnCap,
        userHourCount: hourly,
        maxPerUserPerHour: cfg.maxPerUserPerHour,
      };
      const denied = conversationDecision({
        ...limits,
        addressed,
        automatedReplier: false,
        botLoop: botLoopInChain(chainPosts, botPk, isBotAuthor),
        budgetExceeded: !budget,
        blocklisted: false,
        optedOut: false,
      });
      if (denied || !budget) return { decision: denied ?? ("budget" as const), quotaRule: null };
      const rateStore = {
        rateCountLastHour: (pk: string) => store.rateCountLastHour(pk, client),
        recordRateEvent: (pk: string) => store.recordRateEvent(pk, client),
      };
      if (await rateLimited(rateStore, author, cfg.maxPerUserPerHour)) {
        return { decision: "user_hourly_cap" as const, quotaRule: null };
      }
      const quotaRule = decideQuotaNotice({
        ...limits,
        ...budget,
        userDailyCeiling: cfg.userDailyTokenBudget,
        globalDailyCeiling: cfg.dailyTokenBudget,
      });
      await store.mark(job.mention_key, "processing", { rootUri: root, quotaNotice: quotaRule ?? undefined }, client);
      return { decision: null, quotaRule };
    });
    if (decision) {
      await skip(decision, { rootUri: root });
      if (decision === "user_hourly_cap") metrics.incrementActions("answer", "rate_limited");
      return;
    }
    const oldestHourly = quotaRule === "user_hourly_cap" ? await store.oldestPublishedByAuthorLastHour(author) : null;
    const quotaPrefix = quotaRule ? quotaNoticeSentence(quotaRule, { now: new Date(), oldestHourly }) : undefined;
    const policyMs = Date.now() - policyStarted;

    await delay(cfg.modelDelayMs);
    const fallbackCtx = inferFallbackContext(view.details.content);
    if (await answerBlocked()) {
      await queueFallbackReply({
        store,
        mentionKey: job.mention_key,
        parentUri: sourceUri,
        reason: "model_error",
        context: fallbackCtx,
        quotaPrefix,
        quotaNotice: quotaRule ?? undefined,
        replacePostId,
        persona: personaSnapshot,
      });
      await store.mark(job.mention_key, "processing", { rootUri: root });
      await store.finishWork(job.id, "done");
      return;
    }
    const mentionPost = asChainPost(view);
    const started = Date.now();
    const ac = new AbortController();
    answerAborts?.set(job.mention_key, ac);
    const callAnswer = () =>
      answerMention(
        cfg,
        nexus,
        botPk,
        mentionPost,
        chainPosts,
        { blocked: answerBlocked },
        {
          pool: store.pool,
          mentionKey: job.mention_key,
          author: author,
          storeSwitchOn: gates.scoutSwitchOn,
          storeWebSwitchOn: gates.webSwitchOn,
          personaSwitchOn: gates.stageOn,
        },
        // F-13: re-checked before every tool-loop model step, not just once.
        () => budgetExceeded(store, { global: cfg.dailyTokenBudget, user: cfg.userDailyTokenBudget }, author),
        ac.signal,
        quotaPrefix,
        answeredMentionUris,
        persona,
      );
    try {
      let out;
      try {
        out = await callAnswer();
      } catch (first) {
        if (ac.signal.aborted || (await store.hasActivePublish(job.mention_key))) {
          await store.finishWork(job.id, "done");
          return;
        }
        try {
          // The model fallback already was the retry (or the error must not be retried).
          if (isModelFailureSettled(first)) throw first;
          out = await callAnswer();
        } catch (second) {
          if (ac.signal.aborted || (await store.hasActivePublish(job.mention_key))) {
            await store.finishWork(job.id, "done");
            return;
          }
          const reason = classifyAnswerFailure(second);
          await queueFallbackReply({
            store,
            mentionKey: job.mention_key,
            parentUri: sourceUri,
            reason,
            context: fallbackCtx,
            quotaPrefix,
            quotaNotice: quotaRule ?? undefined,
            replacePostId,
            persona: personaSnapshot,
          });
          await store.mark(job.mention_key, "processing", { rootUri: root });
          await store.finishWork(job.id, "done");
          lg.warn(
            {
              err: String(second),
              fallback_reason: reason,
              kind: "fallback",
              retried: second !== first && !isAbortError(first),
            },
            "answer failed; queued fallback reply",
          );
          return;
        }
      }
      if (out.intent === "ignore" || out.content === null) {
        await store.mark(job.mention_key, "skipped", { rootUri: root });
        await store.finishWork(job.id, "done");
        return;
      }
      const phaseMs = {
        context: contextMs,
        policy: policyMs,
        knowledge: out.phaseMs.knowledge,
        tools: out.phaseMs.tools,
        model: out.phaseMs.model,
        compose: out.phaseMs.compose,
      };
      lg.info(phaseMs, "phase timings");
      if (out.visualReservation) {
        const settlementStarted = Date.now();
        try {
          const chargedTokens = await settleVisualTokens(store.pool, out.visualReservation, {
            phase: out.intent,
            model: cfg.model,
            totalTokens: out.visualUsageTokens,
          });
          const outcome =
            chargedTokens === null
              ? "already_settled"
              : out.visualUsageTokens && out.visualUsageTokens > 0
                ? "settled_reported"
                : "settled_conservative";
          emitImageEvent(
            "info",
            "settlement",
            "image_settlement",
            outcome,
            {
              reserved_tokens: out.visualReservation.estimatedTokens,
              provider_reported_tokens: out.visualUsageTokens ?? 0,
              charged_tokens: chargedTokens ?? 0,
              duration_ms: Date.now() - settlementStarted,
            },
            "image reservation settlement completed",
          );
        } catch {
          emitImageEvent(
            "error",
            "settlement",
            "image_settlement",
            "error",
            {
              reserved_tokens: out.visualReservation.estimatedTokens,
              provider_reported_tokens: out.visualUsageTokens ?? 0,
              duration_ms: Date.now() - settlementStarted,
            },
            "image reservation settlement failed after provider spend",
          );
        }
      }
      const textUsageTokens = out.visualReservation
        ? out.tokens !== null && out.visualUsageTokens !== null && out.visualUsageTokens !== undefined
          ? Math.max(0, out.tokens - out.visualUsageTokens)
          : null
        : out.tokens;
      const textPhase = out.visualReservation ? `${out.intent}_text` : out.intent;
      if (out.textReservation) {
        try {
          await settleTextTokens(store.pool, out.textReservation, {
            phase: textPhase,
            model: cfg.model,
            totalTokens: textUsageTokens,
          });
        } catch (error) {
          lg.error(
            { event: "token_settlement_failed", err: String(error) },
            "text token reservation settlement failed; it expires as conservative usage",
          );
        }
      } else if (textUsageTokens && textUsageTokens > 0) {
        await store.recordUsage({
          mentionKey: job.mention_key,
          publicKey: author,
          phase: textPhase,
          model: cfg.model,
          totalTokens: textUsageTokens,
        });
      }
      await store.auditRoute(job.mention_key, out.intent);
      const tracked = await listTrackedProjectsSafe(store.pool);
      const personTokens = [
        author,
        view.details.author,
        replierDetails?.name,
        replierDetails?.id,
        JEB_PUBKY,
        ...tracked.flatMap((p) => p.pubky_ids),
      ].filter((t): t is string => Boolean(t));
      // Tag proposals can send the answer to a model. Check reason-only secrets
      // before either tagging path. The publisher checks again before signing.
      const reasonScan = scanOutboundText(out.content);
      const tagsEnabled =
        !out.knowledgeFailure &&
        reasonScan.clean &&
        (!persona || persona.capabilities.enabled.has("tags")) &&
        !(await gates.stageOn("tags"));
      const categories = tagsEnabled
        ? await composeReplyTags({
            cfg,
            nexus,
            intent: out.intent,
            postContent: view.details.content,
            content: out.content,
            personTokens,
          })
        : [];
      let finalContent = out.content;
      let finalCategories = categories;
      let finalViolations: unknown[] = Array.isArray(out.violations) ? [...out.violations] : [];
      if (!reasonScan.clean) {
        const rules = reasonScan.hits.map((h) => h.rule);
        for (const rule of rules) metrics.incrementSecurityEvent(rule);
        lg.warn({ event: "security_event", rules }, "secret-scrubber blocked outbound reply in reason before enqueue");
        finalContent = SECRET_DECLINE_REPLY;
        finalCategories = ["declined"];
        finalViolations = [...finalViolations, ...rules.map((r) => ({ rule: "security_event", detail: r }))];
      }
      const evidenceId = await store.insertEvidence({
        mentionKey: job.mention_key,
        intent: out.intent,
        toolTrace: withPersonaSnapshotTrace(
          quotaRule ? [...out.toolTrace, { quota_notice: quotaRule }] : out.toolTrace,
          personaSnapshot,
        ),
        sources: out.sources,
        model: out.knowledgeFailure ? null : cfg.cannedReply ? "canned" : cfg.model,
        tokens: out.tokens,
        latencyMs: Date.now() - started,
        voiceViolations: finalViolations,
        phaseMs,
        categories: finalCategories,
        quotaNotice: quotaRule ?? undefined,
      });
      await store.recordTagEvent({ kind: "suggested", mentionKey: job.mention_key, labels: finalCategories });
      const publishQueued = await store.insertPublishRequest({
        mentionKey: job.mention_key,
        parentUri: sourceUri,
        content: finalContent,
        evidenceId,
        categories: finalCategories,
        replacePostId,
      });
      if (!publishQueued) {
        // R-06: re-processing found an active/published request — the earlier
        // content wins; make the no-op visible.
        lg.info("publish request already exists; keeping earlier queued content");
      }
      const interactionUris = tagsEnabled
        ? interactionTargetUris({
            mention: view,
            explicitAnswerUris: out.interactionPostUris,
          })
        : [];
      const postsByUri = new Map(chainPosts.map((post) => [post.uri, post]));
      for (const targetUri of interactionUris) {
        try {
          let target = postsByUri.get(targetUri);
          if (!target) {
            const targetView = await nexus.post(targetUri);
            if (!targetView) continue;
            const raw = asChainPost(targetView);
            const screened = detector.detect(raw.content, {
              postUri: raw.uri,
              authorId: raw.author,
            });
            target = { ...raw, content: screened.sanitized };
          }
          const targetPersonTokens = [...personTokens, target.author, target.name];
          const labels = samePost(targetUri, job.mention_key)
            ? categories
            : await composeReplyTags({
                cfg,
                nexus,
                intent: out.intent,
                postContent: target.content,
                content: out.content,
                personTokens: targetPersonTokens,
              });
          await enqueueAnsweredArtifactTags(store, {
            targetUri: target.uri,
            sourceMentionUri: job.mention_key,
            labels,
            personTokens: targetPersonTokens,
          });
        } catch (e) {
          lg.warn({ err: String(e) }, "answered interaction tags were not queued");
        }
      }
      await store.finishWork(job.id, "done");
    } finally {
      answerAborts?.delete(job.mention_key);
    }
  } finally {
    stopTimer();
  }
}
