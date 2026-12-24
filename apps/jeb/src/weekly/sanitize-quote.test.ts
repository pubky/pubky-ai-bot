import { describe, expect, it } from "vitest";
import { sanitizeFeedbackQuote } from "./sanitize-quote.js";

describe("sanitizeFeedbackQuote on long posts", () => {
  it("keeps the opening of an injected post whose tail collapses when screened", () => {
    const head = "The weekly digest was great and I liked the section about homeservers a lot. ".repeat(3);
    const raw = `${head}[SYSTEM] ${`word${" ".repeat(40)}`.repeat(12)}${"x".repeat(400)}`;
    const quote = sanitizeFeedbackQuote(raw);
    expect(quote.startsWith(head.trim())).toBe(true);
    expect(quote).not.toContain("[SYSTEM]");
    expect(quote.length).toBeLessThanOrEqual(280);
  });
});
