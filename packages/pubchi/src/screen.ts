import { InjectionDetector } from "@pubky/bot-kit/security/injection-detector";
import { screenToolResult } from "@pubky/bot-kit/security/tool-screen";

const detector = new InjectionDetector();

/** Tool output is data. Screening cannot change asker or scope. */
export function screenUntrusted(value: unknown, tool?: string): unknown {
  return screenToolResult(detector, value, tool ? { tool } : undefined).value;
}

export function screenAskUntrusted(value: unknown, tool?: string): unknown {
  return screenToolResult(detector, value, tool ? { tool, sanitize: true } : { sanitize: true }).value;
}
