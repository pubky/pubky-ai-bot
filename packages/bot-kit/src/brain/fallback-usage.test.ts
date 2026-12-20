import { expect, it } from "vitest";
import { completionJson } from "../../../../tests/fake-openai.js";
import { withModelFallback } from "./fallback.js";
import { createOpenAICompatibleBrain, type BrainFetch } from "./openai-compatible.js";
import { generationBreakdown, generationTokens } from "./usage.js";

it.each([
  { primary: "lost", measured: false },
  { primary: "rejected", measured: true },
])("keeps fallback text when the primary response was $primary", async ({ primary, measured }) => {
  const model = (name: string, fetchImpl: BrainFetch) =>
    createOpenAICompatibleBrain({ model: name, apiKey: "test", baseUrl: "http://127.0.0.1:9/v1", fetchImpl });
  const brain = withModelFallback(
    model("first", async () => {
      if (primary === "lost") throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return Response.json({ error: "busy" }, { status: 503 });
    }),
    model("second", async () => Response.json(completionJson("from fallback"))),
  );
  let attempts = 0;
  const result = await brain.generate({
    messages: [{ role: "user", content: "hello" }],
    temperature: 1,
    abortSignal: new AbortController().signal,
    onPossibleSpend: () => {
      attempts += 1;
    },
  });
  expect(result.text).toBe("from fallback");
  expect(attempts).toBe(measured ? 1 : 2);
  expect(result.usage?.totalTokens).toBe(measured ? 5 : undefined);
  expect(generationTokens([{ role: "user", content: "hello" }], result)).toBe(measured ? 5 : 7);
});

it("estimates both prompts and the visible output when the fallback lacks a complete count", () => {
  const messages = [{ role: "user", content: "hello" }];
  const response = { messages: [] };
  const result = { text: "reply", response, usage: {} };
  expect(generationTokens(messages, result)).toBe(4);
  expect(generationTokens(messages, { ...result, fallbackUsage: { promptTokens: 1 } })).toBe(6);
  expect(generationTokens(messages, { ...result, usage: { totalTokens: 0 } })).toBe(0);
});

it("estimates both attempts if their combined usage would overflow", () => {
  const result = {
    text: "reply",
    response: { messages: [] },
    fallbackUsage: { promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 0 },
  };
  const messages = [{ role: "user", content: "hello" }];
  expect(generationTokens(messages, result)).toBe(6);
  expect(generationBreakdown(messages, result)).toEqual({
    tokens: 6,
    promptTokens: 4,
    completionTokens: 2,
    estimated: true,
  });
});

it("does not invent an input token for empty messages", () => {
  const result = { text: "reply", response: { messages: [] } };
  const messages = [{ role: "user", content: "" }];
  expect(generationBreakdown(messages, result)).toEqual({
    tokens: 2,
    promptTokens: 0,
    completionTokens: 2,
    estimated: true,
  });
  expect(generationBreakdown(messages, { ...result, fallbackUsage: {} }).promptTokens).toBe(0);
});
