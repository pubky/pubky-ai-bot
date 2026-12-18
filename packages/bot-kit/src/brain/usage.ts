import type { ToolLoopGenerateResult } from "./types.js";

export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Never settle a partial or malformed breakdown as if it were complete. */
export function reportedUsageTokens(usage: ToolLoopGenerateResult["usage"]): number | undefined {
  if (!usage) return undefined;
  const { promptTokens, completionTokens, reasoningTokens, totalTokens } = usage;
  if ([promptTokens, completionTokens, reasoningTokens, totalTokens].some((v) => v !== undefined && !isTokenCount(v))) {
    return undefined;
  }
  if (promptTokens === undefined || completionTokens === undefined) return totalTokens;
  const sum = promptTokens + completionTokens + (reasoningTokens ?? 0);
  return isTokenCount(sum) ? sum : undefined;
}

type BrainMessage = { role: string; content: string };

export function estimateBrainTokens(messages: BrainMessage[], output?: string): number {
  const promptChars = messages.reduce((total, message) => total + message.content.length, 0);
  const outputChars = output?.length ?? 0;
  return Math.max(1, Math.ceil(promptChars / 4) + Math.ceil(outputChars / 4));
}

/** For text callers that settle estimates. The tool loop still needs an exact total. */
export function generationTokens(messages: BrainMessage[], result: ToolLoopGenerateResult): number {
  if (result.fallbackUsage) {
    // The same prompt was sent twice. Only the second output is observable.
    const fallback = reportedUsageTokens(result.fallbackUsage) ?? estimateBrainTokens(messages, result.text);
    return estimateBrainTokens(messages) + fallback;
  }
  return reportedUsageTokens(result.usage) ?? estimateBrainTokens(messages, result.text);
}

/** The total drives settlement. Prompt and completion counts are telemetry and may be estimates. */
export function generationBreakdown(messages: BrainMessage[], result: ToolLoopGenerateResult) {
  const usage = result.fallbackUsage ?? result.usage;
  const counters = reportedUsageTokens(usage) === undefined ? undefined : usage;
  const lostPrompt = result.fallbackUsage ? estimateBrainTokens(messages) : 0;
  return {
    tokens: generationTokens(messages, result),
    promptTokens: lostPrompt + (counters?.promptTokens ?? estimateBrainTokens(messages)),
    completionTokens: counters?.completionTokens ?? Math.ceil(result.text.length / 4),
    estimated: lostPrompt > 0 || counters?.promptTokens === undefined || counters?.completionTokens === undefined,
  };
}
