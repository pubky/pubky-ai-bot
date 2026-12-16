import { isTokenCount } from "../bot-kit/brain/usage.js";
import type { Brain } from "../bot-kit/brain/types.js";

/** Never settle a partial or malformed breakdown as if it were complete. */
export function reportedUsageTokens(usage: Awaited<ReturnType<Brain["generate"]>>["usage"]): number | undefined {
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
