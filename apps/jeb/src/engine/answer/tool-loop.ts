import { tool, zodSchema, type ModelMessage, type FilePart, type ImagePart, type ToolSet } from "ai";
import { z } from "zod";
import type { ToolLoopModel } from "@pubky/bot-kit/brain/types";
export type { ToolLoopGenerate, ToolLoopGenerateResult, ToolLoopModel } from "@pubky/bot-kit/brain/types";
import { isModelFailureSettled } from "@pubky/bot-kit/brain";
import { isTokenCount } from "@pubky/bot-kit/brain/usage";
import { TOOL_RESULT_TOTAL_CAP, type ScreenFlag } from "@pubky/bot-kit/security/tool-screen";

import { cutText, fitEvidence } from "./fit-evidence.js";

export type ToolLoopIdentity = {
  /** System prompt body supplied by Jeb. */
  systemPrompt: string;
  /** §2.3 role label; used by the caller’s thread assembler, not the loop. */
  assistantRoleLabel?: string;
  /** §2.3 intro line; used by the caller’s thread assembler, not the loop. */
  introLine?: (botPk: string) => string;
};

export type ToolLoopAddenda = {
  security?: string;
  knowledge?: string;
  scout?: string;
  capability?: string;
  webSearch?: string;
  pubkyOnly?: string;
  guidance?: string;
  /** Already-prefixed extras (evidence map, translate, …). */
  extra?: string;
};

export type ToolLoopTimeouts = {
  modelTimeoutMs: number;
};

export type ToolLoopBudgets = {
  answerBudgetMs: number;
  toolMaxSteps: number;
};

export type ToolLoopCompose = {
  fromEvidencePrompt: string;
  deterministicText: string;
};

export type ToolLoopScreen = (value: unknown, opts: { tool: string }) => { value: unknown; flags: ScreenFlag[] };

export type ToolLoopSpec = {
  description: string;
  parameters: unknown;
  execute: (args: never) => Promise<unknown>;
};

export type KnowledgeFailure = "knowledge_empty" | "knowledge_unavailable";
export type ToolLoopOutcome = "complete" | "deadline" | "budget" | KnowledgeFailure;

/**
 * Caller-supplied policy. The loop executes `tool` before the model and before any other tool,
 * as step 0 of `toolMaxSteps` under the same answer-budget reserve and step timeout as a model step.
 */
export type KnowledgeFirstRoute = {
  tool: string;
  args: unknown;
  /** Names omitted from the model catalog when `allowGraphTools` is false. */
  graphTools: readonly string[];
  allowGraphTools: boolean;
};

export type CreateToolLoopOptions = {
  model: ToolLoopModel;
  tools: Record<string, ToolLoopSpec>;
  screen: ToolLoopScreen;
  compose: ToolLoopCompose;
  timeouts: ToolLoopTimeouts;
  budgets: ToolLoopBudgets;
  identity?: ToolLoopIdentity;
  addenda?: ToolLoopAddenda;
  maxOutputTokens?: number;
  knowledgeFirst?: KnowledgeFirstRoute;
  beforeModel?: (call: {
    messages: ModelMessage[];
    toolSchemas: unknown[];
    maxOutputTokens: number | undefined;
  }) => Promise<ModelMessage[] | void>;
  beforeTool?: (name: string) => Promise<void>;
  afterTool?: (name: string, value: unknown) => Promise<void>;
  takeAdditionalMessages?: () => ModelMessage[];
  knowledgeTool?: (name: string) => boolean;
  isAbortError?: (err: unknown) => boolean;
  fatalToolMessages?: readonly string[];
};

export type ToolLoopRunInput = {
  prompt: string;
  abortSignal?: AbortSignal;
};

export type ToolLoopResult = {
  text: string;
  tokens: number | null;
  imageCallTokens: number | null;
  hasEvidence: boolean;
  budgetExhausted: boolean;
  outcome: ToolLoopOutcome;
  toolTrace: unknown[];
  screenFlags: ScreenFlag[];
  knowledgeMs: number;
  toolsMs: number;
  system: string;
};

export type ToolLoop = {
  system: string;
  tools: ToolSet;
  run: (input: ToolLoopRunInput) => Promise<ToolLoopResult>;
};

/** The search that runs before the model. */
const REQUIRED_CALL_ID = "knowledge-first";
const DEFAULT_FATAL = ["generation switch on", "token budget exceeded"] as const;

/** Same join as Jeb `answer.ts` before the step-10 move. Empty addenda stay empty (extra spaces). */
export function assembleAnswerSystemPrompt(
  identity: Pick<ToolLoopIdentity, "systemPrompt">,
  addenda: ToolLoopAddenda = {},
): string {
  const security = addenda.security ?? "";
  const pubkyOnly = addenda.pubkyOnly ? `${addenda.pubkyOnly} ` : "";
  const knowledge = addenda.knowledge ?? "";
  const scout = addenda.scout ?? "";
  const capability = addenda.capability ?? "";
  const webSearch = addenda.webSearch ?? "";
  const guidance = addenda.guidance ? ` ${addenda.guidance}` : "";
  const extra = addenda.extra ?? "";
  return `${identity.systemPrompt} ${security} ${pubkyOnly}${knowledge} ${scout} ${capability} ${webSearch}${guidance}${extra}`;
}

export function defaultIsAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err ? String((err as { name: unknown }).name) : "";
  const msg = "message" in err && typeof err.message === "string" ? err.message : "";
  return name === "AbortError" || name === "TimeoutError" || /abort/i.test(msg);
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

/** Rejects on abort; a later settlement of `work` is observed and dropped. */
function raceAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function composeReserveMs(timeouts: ToolLoopTimeouts, budgets: ToolLoopBudgets): number {
  const budget = budgets.answerBudgetMs;
  return Math.min(timeouts.modelTimeoutMs * 2, Math.max(500, Math.floor(budget * 0.4)));
}

function usableKnowledgeChunk(chunk: unknown): boolean {
  if (!chunk || typeof chunk !== "object" || !("content" in chunk) || typeof chunk.content !== "string") return false;
  const text = chunk.content.replace(/\[(?:redacted|removed|filtered)\]|\.\.\.\[truncated\]/gi, "");
  return /[\p{L}\p{N}]/u.test(text);
}

// A search with no matches differs from a search whose last passage was lost to screening.
// `transient` marks a search that returned no result list at all, which a second call can fix.
function knowledgeForModel(value: unknown): { value: unknown; failure?: KnowledgeFailure; transient?: boolean } {
  if (!value || typeof value !== "object" || "error" in value || !("chunks" in value) || !Array.isArray(value.chunks)) {
    return { value, failure: "knowledge_unavailable", transient: true };
  }
  if (value.chunks.length === 0) {
    return { value, failure: "truncated" in value && value.truncated ? "knowledge_unavailable" : "knowledge_empty" };
  }
  const chunks = value.chunks.filter(usableKnowledgeChunk);
  if (!chunks.length) return { value: { error: "knowledge unavailable" }, failure: "knowledge_unavailable" };
  return { value: { ...value, chunks } };
}

function hasToolEvidence(result: unknown): boolean {
  // SDK tool results wrap the screened value in output. Other brains may return it directly.
  const value = result && typeof result === "object" && "output" in result ? result.output : result;
  if (typeof value === "string") return Boolean(value.trim());
  if (!value || typeof value !== "object" || "error" in value) return false;
  if ("chunks" in value) return Array.isArray(value.chunks) && value.chunks.some(usableKnowledgeChunk);
  return Object.keys(value).length > 0;
}

function withFlags(trace: unknown[], screenFlags: ScreenFlag[], budgetExhausted: boolean): unknown[] {
  const out = [...trace];
  if (budgetExhausted) out.push({ budget_exhausted: true });
  if (screenFlags.length) out.push({ screening_flags: screenFlags });
  return out;
}

/** SDK 7 accepts both legacy images and files with a top-level or full media type. */
export function isImagePart(part: Exclude<ModelMessage["content"], string>[number]): part is FilePart | ImagePart {
  return part.type === "image" || (part.type === "file" && /^image(?:\/|$)/i.test(part.mediaType.trim()));
}

export function messagesContainImages(messages: ModelMessage[]): boolean {
  return messages.some((message) => Array.isArray(message.content) && message.content.some(isImagePart));
}

/** The words of a message. Image data would fill the space and mean nothing as text. */
function messageText(message: ModelMessage | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** Less room than this holds no useful part of a passage with its source. */
const MIN_LATER_RESULT = 1_000;

/** The start of every result after the required search, so each search keeps its best passage. */
function laterEvidence(messages: ModelMessage[]): string {
  const results = messages
    .flatMap((message) => (message.role === "tool" ? message.content : []))
    .filter((part) => !("toolCallId" in part) || part.toolCallId !== REQUIRED_CALL_ID);
  // The line about the results without room counts too.
  const room = TOOL_RESULT_TOTAL_CAP - 40;
  const share = Math.max(MIN_LATER_RESULT, Math.floor(room / Math.max(1, results.length)));
  const shown = results.slice(0, Math.floor(room / share));
  const lines = shown.map((part) => {
    if (part.type !== "tool-result") return fitEvidence(part, share - 1);
    const value = "value" in part.output ? part.output.value : part.output;
    return `${part.toolName}: ${fitEvidence(value, share - part.toolName.length - 3)}`;
  });
  const left = results.length - shown.length;
  return [...lines, ...(left > 0 ? [`${left} more results had no room.`] : [])].join("\n");
}

interface RequiredEvidence {
  args: unknown;
  result: unknown;
}

/** A shorter request for the second attempt: the whole required search and a part of each later one. */
function trimmedComposeMessages(
  messages: ModelMessage[],
  prompt: string,
  required: RequiredEvidence | undefined,
  imagesLeftOut: boolean,
): ModelMessage[] {
  const systemMessage = messages.find((message) => message.role === "system");
  const userMessage = messages.find((message) => message.role === "user");
  const request = cutText(messageText(userMessage), 4_000);
  // The query has its own limit. A long one must not push passages out of the result.
  const query = fitEvidence(required?.args, 1_000);
  const knowledgeText = fitEvidence(required?.result, TOOL_RESULT_TOTAL_CAP);
  const imageNote = imagesLeftOut
    ? "\n\nImages were attached, but there is no time left to look at them. If the answer depends on one, say that you could not look at it this time."
    : "";
  return [
    ...(systemMessage ? [systemMessage] : []),
    {
      role: "user",
      content: `${prompt}${imageNote}\n\nOriginal request:\n${request}\n\nRequired knowledge search: ${query}\nRequired knowledge evidence:\n${knowledgeText}\n\nLater evidence, each result cut short:\n${laterEvidence(messages)}`,
    },
  ];
}

async function runWithStepTimeout<T>(
  ms: number,
  parent: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent?.aborted) throw abortError();
  const ac = new AbortController();
  const onParent = () => ac.abort();
  parent?.addEventListener("abort", onParent);
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fn(ac.signal);
  } finally {
    clearTimeout(t);
    parent?.removeEventListener("abort", onParent);
  }
}

/**
 * Generic generateText step loop: wrap/register tools, per-step timeout,
 * overall answer budget, in-band `{error}` tool results, screening, tokens, trace.
 */
export function createToolLoop(opts: CreateToolLoopOptions): ToolLoop {
  const identity = opts.identity ?? { systemPrompt: "" };
  const addenda = opts.addenda ?? {};
  const system = assembleAnswerSystemPrompt(identity, addenda);
  const isAbort = opts.isAbortError ?? defaultIsAbortError;
  const fatal = new Set(opts.fatalToolMessages ?? DEFAULT_FATAL);
  const state = { screenFlags: [] as ScreenFlag[], knowledgeMs: 0, toolsMs: 0 };

  const wrap =
    <A, R>(name: string, fn: (args: A) => Promise<R>, signal?: AbortSignal) =>
    async (args: A): Promise<R> => {
      const bounded = <T>(work: Promise<T>): Promise<T> => (signal ? raceAbort(signal, work) : work);
      if (opts.beforeTool) await bounded(opts.beforeTool(name));
      const toolStarted = Date.now();
      const recordMs = () => {
        const toolMs = Date.now() - toolStarted;
        if (opts.knowledgeTool?.(name)) state.knowledgeMs += toolMs;
        else state.toolsMs += toolMs;
      };
      try {
        const out = await bounded(fn(args));
        recordMs();
        const screened = opts.screen(out, { tool: name });
        if (screened.flags.length) state.screenFlags.push(...screened.flags);
        if (opts.afterTool) await opts.afterTool(name, screened.value);
        return screened.value as R;
      } catch (e) {
        recordMs();
        if (isAbort(e)) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        if (fatal.has(msg)) throw e;
        const screened = opts.screen({ error: msg }, { tool: name });
        if (screened.flags.length) state.screenFlags.push(...screened.flags);
        if (opts.afterTool) await opts.afterTool(name, screened.value);
        return screened.value as R;
      }
    };

  const registered: ToolSet = {};
  const toolSchemas: Array<{ name: string; description: string; parameters: unknown }> = [];
  for (const [name, spec] of Object.entries(opts.tools)) {
    if (!(spec.parameters instanceof z.ZodType)) throw new TypeError(`Expected a Zod schema for ${name}`);
    const inputSchema = zodSchema(spec.parameters);
    const parameters = inputSchema.jsonSchema;
    toolSchemas.push({ name, description: spec.description, parameters });
    registered[name] = tool({
      description: spec.description,
      inputSchema,
      execute: async (args) => {
        const result = await wrap(name, spec.execute)(args as never);
        // Optional calls are serialized into the next message by the SDK.
        return name === opts.knowledgeFirst?.tool || opts.knowledgeTool?.(name)
          ? knowledgeForModel(result).value
          : result;
      },
    });
  }
  const graphNames = new Set(opts.knowledgeFirst?.graphTools ?? []);
  const modelTools =
    !opts.knowledgeFirst || opts.knowledgeFirst.allowGraphTools
      ? registered
      : Object.fromEntries(Object.entries(registered).filter(([name]) => !graphNames.has(name)));
  const schemasFor = (stepTools: ToolSet | undefined): unknown[] => {
    if (!stepTools) return [];
    const names = new Set(Object.keys(stepTools));
    return toolSchemas.filter((schema) => names.has(schema.name));
  };

  const run = async (input: ToolLoopRunInput): Promise<ToolLoopResult> => {
    state.screenFlags = [];
    state.knowledgeMs = 0;
    state.toolsMs = 0;
    const trace: unknown[] = [];
    const deadline = Date.now() + opts.budgets.answerBudgetMs;
    const reserve = composeReserveMs(opts.timeouts, opts.budgets);
    let messages: ModelMessage[] = [
      { role: "system", content: system },
      { role: "user", content: input.prompt },
    ];
    let text = "";
    let tokens: number | null = 0;
    let imageCallTokens = 0;
    let imageUsageObserved = false;
    let imageUsageUnknown = false;
    let hasEvidence = false;
    let madeProgress = false;
    let budgetExhausted = false;
    let outcome: ToolLoopOutcome = "complete";
    const remaining = () => deadline - Date.now();
    const stoppedWithoutEvidence = (stopped: Exclude<ToolLoopOutcome, "complete">): ToolLoopResult => {
      const exhausted = stopped === "budget" || stopped === "deadline";
      return {
        text: "",
        tokens: exhausted ? null : 0,
        imageCallTokens: null,
        hasEvidence: false,
        budgetExhausted: exhausted,
        outcome: stopped,
        toolTrace: withFlags(trace, state.screenFlags, exhausted),
        screenFlags: [...state.screenFlags],
        knowledgeMs: state.knowledgeMs,
        toolsMs: state.toolsMs,
        system,
      };
    };

    let firstModelStep = 0;
    let requiredEvidence: RequiredEvidence | undefined;
    const route = opts.knowledgeFirst;
    if (route) {
      if (input.abortSignal?.aborted) throw abortError();
      const spec = opts.tools[route.tool];
      if (!spec) throw new Error(`knowledge route requires registered tool ${route.tool}`);
      // The required call is step 0 of the answer budget: without room for it the model must not answer ungrounded.
      if (opts.budgets.toolMaxSteps < 1 || remaining() <= reserve) return stoppedWithoutEvidence("budget");
      firstModelStep = 1;
      const toolCallId = REQUIRED_CALL_ID;
      // Resolves to undefined when the step deadline ends the call.
      const requiredSearch = async () => {
        const stepMs = Math.min(opts.timeouts.modelTimeoutMs, Math.max(1, remaining() - reserve));
        try {
          const screened = await runWithStepTimeout(stepMs, input.abortSignal, (signal) =>
            wrap(route.tool, spec.execute, signal)(route.args as never),
          );
          if (input.abortSignal?.aborted) throw abortError();
          return knowledgeForModel(screened);
        } catch (e) {
          if (input.abortSignal?.aborted) throw abortError();
          if (isAbort(e)) return undefined;
          throw e;
        }
      };
      let search = await requiredSearch();
      if (!search) return stoppedWithoutEvidence("deadline");
      trace.push({ toolCalls: [{ name: route.tool, args: route.args }] });
      // A dropped pooled connection fails one call and not the next. Retry once
      // before the fixed reply; an outage, or a retry that runs out of time, still ends there.
      if (search.transient && remaining() > reserve) {
        trace.push({ knowledge_retry: search.failure });
        search = (await requiredSearch()) ?? search;
      }
      const { value, failure } = search;
      if (failure) {
        trace.push({ knowledge: failure });
        return stoppedWithoutEvidence(failure);
      }
      hasEvidence = true;
      madeProgress = true;
      requiredEvidence = { args: route.args, result: value };
      messages = [
        ...messages,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId, toolName: route.tool, input: route.args }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId,
              toolName: route.tool,
              output: { type: "json", value: JSON.parse(JSON.stringify(value ?? null)) },
            },
          ],
        },
      ];
    }

    const generate = async (
      stepMessages: ModelMessage[],
      stepTools: ToolSet | undefined,
      signal: AbortSignal,
      fallbackOnly = false,
    ) => {
      const boundedMessages =
        (await opts.beforeModel?.({
          messages: stepMessages,
          toolSchemas: schemasFor(stepTools),
          maxOutputTokens: opts.maxOutputTokens,
        })) ?? stepMessages;
      const imageBearing = messagesContainImages(boundedMessages);
      try {
        const out = await opts.model.generate({
          messages: boundedMessages,
          tools: stepTools,
          temperature: opts.model.temperature,
          abortSignal: signal,
          maxOutputTokens: opts.maxOutputTokens,
          ...(fallbackOnly ? { fallbackOnly } : {}),
        });
        const used = out.usage?.totalTokens;
        if (!isTokenCount(used)) {
          tokens = null;
          if (imageBearing) imageUsageUnknown = true;
        } else {
          if (tokens !== null) tokens = isTokenCount(tokens + used) ? tokens + used : null;
          if (imageBearing) {
            imageCallTokens += used;
            imageUsageObserved = true;
            if (!isTokenCount(imageCallTokens)) imageUsageUnknown = true;
          }
        }
        return out;
      } catch (error) {
        // A later compose retry cannot recover usage from a failed generation.
        tokens = null;
        if (imageBearing) imageUsageUnknown = true;
        throw error;
      }
    };

    for (let step = firstModelStep; step < opts.budgets.toolMaxSteps; step++) {
      if (input.abortSignal?.aborted) throw abortError();
      if (remaining() <= reserve) {
        budgetExhausted = true;
        outcome = "budget";
        break;
      }
      const stepMs = Math.min(opts.timeouts.modelTimeoutMs, Math.max(1, remaining() - reserve));
      try {
        const additional = opts.takeAdditionalMessages?.() ?? [];
        if (additional.length) messages = [...messages, ...additional];
        const out = await runWithStepTimeout(stepMs, input.abortSignal, (signal) =>
          generate(messages, modelTools, signal),
        );
        trace.push({
          toolCalls: out.toolCalls?.map((c) => ({ name: c.toolName, args: c.args })),
        });
        // A partial reply or a failed optional tool can still merit a compose retry.
        if (out.text.trim() || out.toolCalls?.length || out.toolResults?.length) madeProgress = true;
        if (out.toolResults?.some(hasToolEvidence)) hasEvidence = true;
        if (out.text.trim()) text = out.text;
        messages = [...messages, ...out.response.messages];
        if (!out.toolCalls?.length) {
          return {
            text,
            tokens,
            imageCallTokens: imageUsageObserved && !imageUsageUnknown ? imageCallTokens : null,
            hasEvidence,
            budgetExhausted,
            outcome,
            toolTrace: withFlags(trace, state.screenFlags, budgetExhausted),
            screenFlags: [...state.screenFlags],
            knowledgeMs: state.knowledgeMs,
            toolsMs: state.toolsMs,
            system,
          };
        }
      } catch (e) {
        if (input.abortSignal?.aborted) throw abortError();
        if (isAbort(e) && madeProgress) {
          budgetExhausted = true;
          outcome = "deadline";
          break;
        }
        if (isAbort(e)) {
          return {
            text,
            tokens,
            imageCallTokens: imageUsageObserved && !imageUsageUnknown ? imageCallTokens : null,
            hasEvidence,
            budgetExhausted: true,
            outcome: "deadline",
            toolTrace: withFlags(trace, state.screenFlags, true),
            screenFlags: [...state.screenFlags],
            knowledgeMs: state.knowledgeMs,
            toolsMs: state.toolsMs,
            system,
          };
        }
        throw e;
      }
    }

    if (!madeProgress) {
      return {
        text: "",
        tokens,
        imageCallTokens: imageUsageObserved && !imageUsageUnknown ? imageCallTokens : null,
        hasEvidence: false,
        budgetExhausted,
        outcome: budgetExhausted ? outcome : "complete",
        toolTrace: withFlags(trace, state.screenFlags, budgetExhausted),
        screenFlags: [...state.screenFlags],
        knowledgeMs: state.knowledgeMs,
        toolsMs: state.toolsMs,
        system,
      };
    }
    const composeMessages: ModelMessage[] = [
      ...messages,
      ...(opts.takeAdditionalMessages?.() ?? []),
      { role: "user", content: opts.compose.fromEvidencePrompt },
    ];
    let composeSucceeded = false;
    let composeFailure: "no_time" | "empty" | "timeout" | "error" = "no_time";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (remaining() <= 0) break;
      const attemptsLeft = 2 - attempt;
      const composeMs = Math.min(opts.timeouts.modelTimeoutMs, Math.max(1, Math.floor(remaining() / attemptsLeft)));
      const attemptMessages =
        attempt === 0
          ? composeMessages
          : trimmedComposeMessages(
              messages,
              opts.compose.fromEvidencePrompt,
              requiredEvidence,
              messagesContainImages(composeMessages),
            );
      try {
        const out = await runWithStepTimeout(composeMs, input.abortSignal, (signal) =>
          // The fallback window is often longer than this attempt, so a slow
          // primary would use up both. The retry goes to the fallback model.
          generate(attemptMessages, undefined, signal, attempt > 0),
        );
        if (!out.text.trim()) {
          composeFailure = "empty";
          continue;
        }
        text = out.text;
        composeSucceeded = true;
        break;
      } catch (e) {
        if (input.abortSignal?.aborted) throw abortError();
        const msg = e instanceof Error ? e.message : String(e);
        if (fatal.has(msg)) throw e;
        composeFailure = isAbort(e) ? "timeout" : "error";
        // The model route already used its fallback or refused to. Another request would go past that decision.
        if (isModelFailureSettled(e)) break;
      }
    }
    if (!composeSucceeded) {
      text = opts.compose.deterministicText;
      trace.push({ compose_failed: composeFailure });
    }
    return {
      text,
      tokens,
      imageCallTokens: imageUsageObserved && !imageUsageUnknown ? imageCallTokens : null,
      hasEvidence,
      budgetExhausted,
      outcome,
      toolTrace: withFlags(trace, state.screenFlags, budgetExhausted),
      screenFlags: [...state.screenFlags],
      knowledgeMs: state.knowledgeMs,
      toolsMs: state.toolsMs,
      system,
    };
  };

  return { system, tools: registered, run };
}
