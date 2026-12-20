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

function promptEstimate(messages: BrainMessage[]): number {
  return Math.ceil(messages.reduce((total, message) => total + message.content.length, 0) / 4);
}

export function estimateBrainTokens(messages: BrainMessage[], output?: string): number {
  return Math.max(1, promptEstimate(messages) + Math.ceil((output?.length ?? 0) / 4));
}

/** For text callers that settle estimates. The tool loop still needs an exact total. */
export function generationTokens(messages: BrainMessage[], result: ToolLoopGenerateResult): number {
  return generationBreakdown(messages, result).tokens;
}

/** The total drives settlement. Prompt and completion counts are telemetry and may be estimates. */
export function generationBreakdown(messages: BrainMessage[], result: ToolLoopGenerateResult) {
  const usage = result.fallbackUsage ?? result.usage;
  const reported = reportedUsageTokens(usage);
  const prompt = promptEstimate(messages);
  // A lost primary sent the same prompt. Reject even valid counters if the combined total overflows.
  const lostPrompt = result.fallbackUsage ? prompt : 0;
  const measured = reported !== undefined && isTokenCount(lostPrompt + reported);
  const counters = measured ? usage : undefined;
  return {
    tokens: lostPrompt + (measured ? reported : estimateBrainTokens(messages, result.text)),
    promptTokens: lostPrompt + (counters?.promptTokens ?? prompt),
    completionTokens: counters?.completionTokens ?? Math.ceil(result.text.length / 4),
    estimated:
      Boolean(result.fallbackUsage) || counters?.promptTokens === undefined || counters?.completionTokens === undefined,
  };
}
