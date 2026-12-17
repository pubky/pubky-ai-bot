import type { ToolLoopGenerateResult } from "../answer/tool-loop.js";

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
