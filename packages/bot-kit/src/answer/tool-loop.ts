import { tool, zodSchema, type ModelMessage, type FilePart, type ImagePart, type ToolSet, type JSONValue } from "ai";
import { z } from "zod";
import { isTokenCount } from "../brain/usage.js";
import type { ScreenFlag } from "../security/tool-screen.js";

export type ToolLoopIdentity = {
  /** System prompt body. Kit does not bake a bot name. */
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

type ModelUsage = {
  totalTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
};

export type ToolLoopGenerateResult = {
  text: string;
  toolCalls?: Array<{ toolName: string; args: unknown }>;
  toolResults?: unknown[];
  finishReason?: string;
  usage?: ModelUsage;
  /** Only the fallback attempt, when a lost primary makes the combined usage unknown. */
  fallbackUsage?: ModelUsage;
  response: { messages: ModelMessage[] };
};

export type ToolLoopGenerate = (args: {
  messages: ModelMessage[];
  tools?: ToolSet;
  temperature: number;
  abortSignal: AbortSignal;
  maxOutputTokens?: number;
  providerOptions?: Record<string, Record<string, JSONValue>>;
  /**
   * Model routes only: answer from the primary model alone for the whole
   * caller deadline, with no mid-call switch to the fallback model. Brains
   * without a fallback route ignore it.
   */
  primaryOnly?: boolean;
  /** Called when the provider may have spent tokens, before decoding or executing tools. */
  onPossibleSpend?: () => void;
}) => Promise<ToolLoopGenerateResult>;

export type ToolLoopModel = {
  generate: ToolLoopGenerate;
  temperature: number;
};

export type ToolLoopOutcome = "complete" | "deadline" | "budget";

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

function stepHasEvidence(out: { text: string; toolCalls?: unknown[]; toolResults?: unknown[] }): boolean {
  if (out.text.trim()) return true;
  if (out.toolCalls && out.toolCalls.length > 0) return true;
  if (out.toolResults && out.toolResults.length > 0) return true;
  return false;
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

function boundedJson(value: unknown, max: number): string {
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return String(value).slice(0, max);
  }
}

function trimmedComposeMessages(
  messages: ModelMessage[],
  prompt: string,
  forcedKnowledgeEvidence: unknown,
): ModelMessage[] {
  const systemMessage = messages.find((message) => message.role === "system");
  const userMessage = messages.find((message) => message.role === "user");
  const evidence = messages.filter((message) => message.role === "tool" || message.role === "assistant");
  const request = boundedJson(userMessage?.content ?? "", 4_000);
  const knowledgeText = boundedJson(forcedKnowledgeEvidence, 8_000);
  const evidenceText = boundedJson(evidence.slice(-8), 8_000);
  return [
    ...(systemMessage ? [systemMessage] : []),
    {
      role: "user",
      content: `${prompt}\n\nOriginal request:\n${request}\n\nRequired knowledge evidence:\n${knowledgeText}\n\nRecent bounded evidence:\n${evidenceText}`,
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
      execute: (args) => wrap(name, spec.execute)(args as never),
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
    let budgetExhausted = false;
    let outcome: ToolLoopOutcome = "complete";
    const remaining = () => deadline - Date.now();
    const stoppedWithoutEvidence = (stopped: Exclude<ToolLoopOutcome, "complete">): ToolLoopResult => ({
      text: "",
      tokens: null,
      imageCallTokens: null,
      hasEvidence: false,
      budgetExhausted: true,
      outcome: stopped,
      toolTrace: withFlags(trace, state.screenFlags, true),
      screenFlags: [...state.screenFlags],
      knowledgeMs: state.knowledgeMs,
      toolsMs: state.toolsMs,
      system,
    });

    let firstModelStep = 0;
    let forcedKnowledgeEvidence: unknown;
    const route = opts.knowledgeFirst;
    if (route) {
      if (input.abortSignal?.aborted) throw abortError();
      const spec = opts.tools[route.tool];
      if (!spec) throw new Error(`knowledge route requires registered tool ${route.tool}`);
      // The required call is step 0 of the answer budget: without room for it the model must not answer ungrounded.
      if (opts.budgets.toolMaxSteps < 1 || remaining() <= reserve) return stoppedWithoutEvidence("budget");
      firstModelStep = 1;
      const stepMs = Math.min(opts.timeouts.modelTimeoutMs, Math.max(1, remaining() - reserve));
      const toolCallId = "knowledge-first";
      let value: unknown;
      try {
        value = await runWithStepTimeout(stepMs, input.abortSignal, (signal) =>
          wrap(route.tool, spec.execute, signal)(route.args as never),
        );
      } catch (e) {
        if (input.abortSignal?.aborted) throw abortError();
        if (isAbort(e)) return stoppedWithoutEvidence("deadline");
        throw e;
      }
      hasEvidence = true;
      forcedKnowledgeEvidence = { tool: route.tool, args: route.args, result: value };
      trace.push({ toolCalls: [{ name: route.tool, args: route.args }] });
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

    const generate = async (stepMessages: ModelMessage[], stepTools: ToolSet | undefined, signal: AbortSignal) => {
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
        if (stepHasEvidence(out)) hasEvidence = true;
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
        if (isAbort(e) && hasEvidence) {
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

    if (!hasEvidence && !text.trim()) {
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
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (remaining() <= 0) break;
      const attemptsLeft = 2 - attempt;
      const composeMs = Math.min(opts.timeouts.modelTimeoutMs, Math.max(1, Math.floor(remaining() / attemptsLeft)));
      const attemptMessages =
        attempt === 0
          ? composeMessages
          : trimmedComposeMessages(messages, opts.compose.fromEvidencePrompt, forcedKnowledgeEvidence);
      try {
        const out = await runWithStepTimeout(composeMs, input.abortSignal, (signal) =>
          generate(attemptMessages, undefined, signal),
        );
        if (!out.text.trim()) continue;
        text = out.text;
        composeSucceeded = true;
        break;
      } catch (e) {
        if (input.abortSignal?.aborted) throw abortError();
        const msg = e instanceof Error ? e.message : String(e);
        if (fatal.has(msg)) throw e;
      }
    }
    if (!composeSucceeded) text = opts.compose.deterministicText;
    return {
      text,
      tokens,
      imageCallTokens: imageUsageObserved && !imageUsageUnknown ? imageCallTokens : null,
      hasEvidence: true,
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
