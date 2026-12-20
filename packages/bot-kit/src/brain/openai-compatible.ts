import { createOpenAI } from "@ai-sdk/openai";
import { generateText, isStepCount } from "ai";
import { capResponseBody } from "../http.js";
import { assertBrainEgressAllowed, hostnameFromBaseUrl, isAllowedBrainHost } from "./egress.js";
import { isTokenCount } from "./usage.js";
import type { Brain, BrainCreateOptions } from "./types.js";

export const DEFAULT_MAX_CONTEXT_TOKENS = 128_000;

export type BrainFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const PRE_CONNECT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);

function failedBeforeConnect(error: unknown): boolean {
  // Native fetch wraps the network error in TypeError.cause.
  const cause = error instanceof Error ? error.cause : undefined;
  return [error, cause].some(
    (e) =>
      e !== null && typeof e === "object" && "code" in e && typeof e.code === "string" && PRE_CONNECT_CODES.has(e.code),
  );
}

/**
 * Model HTTP that never follows redirects, so Authorization cannot leave the
 * allowlisted host. A 3xx response is treated as an error even when the
 * underlying fetch does not itself follow it.
 */
export function createGuardedBrainFetch(opts?: {
  fetchImpl?: BrainFetch;
  dangerous?: boolean;
  onPossibleSpend?: () => void;
}): BrainFetch {
  const impl = opts?.fetchImpl ?? fetch;
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const host = hostnameFromBaseUrl(url);
    if (!isAllowedBrainHost(host) && !opts?.dangerous) {
      throw new Error(`brain egress refused: host '${host}'`);
    }
    init?.signal?.throwIfAborted();
    // Cancellation must report possible spend before an outer deadline settles.
    // The fetch rejection can arrive later, or the transport may ignore abort.
    let notified = false;
    const possibleSpend = () => {
      if (notified) return;
      notified = true;
      opts?.onPossibleSpend?.();
    };
    init?.signal?.addEventListener("abort", possibleSpend, { once: true });
    let res: Response;
    try {
      res = await impl(input, { ...init, redirect: "error" });
    } catch (error) {
      if (!failedBeforeConnect(error)) possibleSpend();
      throw error;
    } finally {
      init?.signal?.removeEventListener("abort", possibleSpend);
    }
    if (res.ok) possibleSpend();
    if (res.status >= 300 && res.status < 400) {
      throw new Error("brain egress redirect refused");
    }
    return capResponseBody(res);
  };
}

/**
 * Generic OpenAI-compatible adapter (Vercel AI `createOpenAI`).
 * Used by Jeb today against Moonshot and by the swap proof against any
 * allowlisted OpenAI-compatible base URL.
 */
export function createOpenAICompatibleBrain(
  opts: BrainCreateOptions & { providerId?: string; fetchImpl?: BrainFetch },
): Brain {
  const baseUrl = opts.baseUrl?.trim();
  if (!baseUrl) throw new Error("openai-compatible brain requires a base URL");
  const apiKey = opts.apiKey?.trim();
  if (!apiKey) throw new Error("openai-compatible brain requires an API key");
  assertBrainEgressAllowed(baseUrl, { dangerous: opts.egressDangerous });
  const temperature = opts.temperature ?? 1;
  const maxContextTokens = opts.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const providerId = opts.providerId ?? "openai-compatible";
  const createProvider = (providerBody?: Record<string, unknown>, onPossibleSpend?: () => void) => {
    const fetchImpl: BrainFetch = async (input, init) => {
      if (!providerBody || !init?.body || typeof init.body !== "string") {
        return (opts.fetchImpl ?? fetch)(input, init);
      }
      const body = JSON.parse(init.body) as Record<string, unknown>;
      return (opts.fetchImpl ?? fetch)(input, {
        ...init,
        body: JSON.stringify({ ...body, ...providerBody }),
      });
    };
    return createOpenAI({
      apiKey,
      baseURL: baseUrl,
      fetch: createGuardedBrainFetch({ fetchImpl, dangerous: opts.egressDangerous, onPossibleSpend }),
    });
  };
  return {
    capabilities: {
      name: opts.model,
      providerId,
      supportsTools: true,
      supportsImages: opts.supportsImages ?? false,
      maxContextTokens,
      samplingDefaults: { temperature },
    },
    temperature,
    generate: async ({
      messages,
      tools: stepTools,
      temperature: stepTemp,
      abortSignal,
      maxOutputTokens,
      providerOptions,
      onPossibleSpend,
    }) => {
      const providerBody = providerId === "moonshot" ? providerOptions?.moonshot : undefined;
      const openai = createProvider(providerBody, onPossibleSpend);
      const thinking = providerBody?.thinking;
      const requestTemperature =
        thinking && typeof thinking === "object" && (thinking as Record<string, unknown>).type === "disabled"
          ? 0.6
          : stepTemp;
      // Only the bot builds the leading system message. Keep any later messages
      // subject to the SDK's default rejection of embedded system instructions.
      const system = messages[0]?.role === "system" ? messages[0] : undefined;
      if (system && messages.length === 1) throw new Error("A system message requires a following message");
      // SDK 7 validates the batch but would still execute its valid siblings.
      // Do not pay for tools from a rejected batch and again on a later retry.
      let invalidBatch = false;
      const out = await generateText({
        onLanguageModelCallEnd: ({ content }) => {
          invalidBatch = content.some((part) => part.type === "tool-call" && part.invalid);
        },
        toolApproval: () => (invalidBatch ? "denied" : "not-applicable"),
        model: openai.chat(opts.model),
        instructions: system,
        messages: system ? messages.slice(1) : messages,
        stopWhen: isStepCount(1),
        maxRetries: 0,
        temperature: requestTemperature,
        abortSignal,
        maxOutputTokens,
        tools: stepTools,
        providerOptions,
      });
      // The Kit screens ordinary tool errors itself. SDK 7 returns uncaught
      // failures (including our budget and kill switches) as content.
      for (const part of out.content) {
        if (part.type === "tool-call" && part.invalid) throw part.error;
        if (part.type === "tool-error") throw part.error;
      }
      // The OpenAI adapter supplies zero for a missing counter. Missing is not
      // measured usage, so keep the reservation if either counter was absent.
      const raw = out.usage.raw;
      const complete =
        isTokenCount(raw?.prompt_tokens) && isTokenCount(raw.completion_tokens) && isTokenCount(out.usage.totalTokens);
      return {
        text: out.text,
        finishReason: out.finishReason,
        toolCalls: out.toolCalls.map(({ toolName, input }) => ({ toolName, args: input })),
        toolResults: out.toolResults,
        usage: complete
          ? {
              promptTokens: out.usage.inputTokens,
              // Completion already includes reasoning. Pubchi sums these fields.
              completionTokens: out.usage.outputTokens,
              totalTokens: out.usage.totalTokens,
            }
          : {},
        // Drop undefined SDK metadata before the next step's strict byte
        // accounting. Only normalize generated chat messages, never user images.
        response: { messages: JSON.parse(JSON.stringify(out.response.messages)) },
      };
    },
  };
}
