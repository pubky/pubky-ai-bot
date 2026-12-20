import { describe, expect, it } from "vitest";
import { z } from "zod";
import { completionJson, startFakeOpenAI } from "../../../tests/fake-openai.js";
import { createToolLoop } from "./engine/answer/tool-loop.js";
import { createHostedMoonshotBrain } from "@pubky/bot-kit/brain";
import { estimateModelCallHardUpperBound } from "./model-call-budget.js";

function toolRequest(args: unknown) {
  return completionJson("", {
    toolCalls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: JSON.stringify(args) } }],
  });
}

const lookup = {
  description: "Look up a topic",
  parameters: z.object({ topic: z.string() }),
  execute: async ({ topic }: { topic: string }) => ({ topic }),
};
const defaults = {
  identity: { systemPrompt: "Use sources" },
  tools: { lookup },
  budgets: { answerBudgetMs: 20_000, toolMaxSteps: 3 },
  timeouts: { modelTimeoutMs: 3_000 },
  compose: { fromEvidencePrompt: "Summarize", deterministicText: "No answer" },
  screen: (value: unknown) => ({ value, flags: [] }),
  maxOutputTokens: 128,
};

async function fixture(first: Record<string, unknown>) {
  const fake = await startFakeOpenAI({ handler: (n) => ({ json: n === 1 ? first : completionJson("done") }) });
  const model = createHostedMoonshotBrain({ model: "kimi-k3", apiKey: "sk-test", baseUrl: fake.url });
  return {
    model,
    bodies: fake.bodies,
    close: () => new Promise<void>((resolve) => fake.server.close(() => resolve())),
  };
}

describe("SDK chat contract", () => {
  it("keeps one model call per budget check and carries tool input and screened evidence to the next turn", async () => {
    const { model, bodies, close } = await fixture(toolRequest({ topic: "home" }));
    try {
      const bounds: number[] = [];
      const loop = createToolLoop({
        ...defaults,
        model,
        screen: () => ({ value: { safe: true }, flags: [] }),
        beforeModel: async ({ messages, toolSchemas, maxOutputTokens }) => {
          bounds.push(
            estimateModelCallHardUpperBound({
              messages,
              toolSchemas,
              visualTokens: 0,
              maxOutputTokens: maxOutputTokens!,
            }),
          );
        },
      });
      const out = await loop.run({ prompt: "question" });
      expect(out.text).toBe("done");
      expect(out.tokens).toBe(10);
      expect(out.toolTrace[0]).toEqual({ toolCalls: [{ name: "lookup", args: { topic: "home" } }] });
      expect(bounds).toHaveLength(2);
      expect(bounds[1]).toBeGreaterThan(bounds[0]);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({
        max_tokens: 128,
        tools: [{ function: { name: "lookup", parameters: { required: ["topic"] } } }],
      });
      expect(bodies[1].messages).toMatchObject([
        { role: "system", content: expect.stringContaining("Use sources") },
        { role: "user", content: "question" },
        { role: "assistant", tool_calls: [{ id: "c1", function: { name: "lookup", arguments: '{"topic":"home"}' } }] },
        { role: "tool", tool_call_id: "c1", content: '{"safe":true}' },
      ]);
    } finally {
      await close();
    }
  });

  it("sends required knowledge with a matching tool id and counts reasoning once", async () => {
    const { model, bodies, close } = await fixture({
      ...completionJson("done"),
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        total_tokens: 5,
        completion_tokens_details: { reasoning_tokens: 1 },
      },
    });
    try {
      const loop = createToolLoop({
        ...defaults,
        model,
        tools: {
          lookup: { ...lookup, execute: async ({ topic }: { topic: string }) => ({ chunks: [{ content: topic }] }) },
        },
        knowledgeFirst: { tool: "lookup", args: { topic: "docs" }, allowGraphTools: false, graphTools: [] },
      });
      const out = await loop.run({ prompt: "question" });
      expect(out.tokens).toBe(5);
      expect(bodies).toHaveLength(1);
      expect(bodies[0].messages).toMatchObject([
        { role: "system" },
        { role: "user" },
        { role: "assistant", tool_calls: [{ id: "knowledge-first", function: { arguments: '{"topic":"docs"}' } }] },
        { role: "tool", tool_call_id: "knowledge-first", content: '{"chunks":[{"content":"docs"}]}' },
      ]);
    } finally {
      await close();
    }
  });

  it.each(["generation switch on", "token budget exceeded"])(
    "stops on %s without sending the failure to the model",
    async (message) => {
      const { model, bodies, close } = await fixture(toolRequest({ topic: "home" }));
      try {
        const loop = createToolLoop({
          ...defaults,
          model,
          beforeTool: async () => {
            throw new Error(message);
          },
        });
        await expect(loop.run({ prompt: "question" })).rejects.toThrow(message);
        expect(bodies).toHaveLength(1);
      } finally {
        await close();
      }
    },
  );

  it("rejects invalid arguments before executing a tool", async () => {
    const { model, bodies, close } = await fixture(toolRequest({ topic: 42 }));
    try {
      let calls = 0;
      const loop = createToolLoop({
        ...defaults,
        model,
        beforeTool: async () => {
          calls++;
        },
      });
      await expect(loop.run({ prompt: "question" })).rejects.toThrow(/invalid input|validation|invalid arguments/i);
      expect(calls).toBe(0);
      expect(bodies).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("validates the whole batch before running any billable sibling", async () => {
    const first = completionJson("", {
      toolCalls: ["home", 42].map((topic, i) => ({
        id: "c" + i,
        type: "function",
        function: { name: "lookup", arguments: JSON.stringify({ topic }) },
      })),
    });
    const { model, bodies, close } = await fixture(first);
    try {
      let calls = 0;
      const loop = createToolLoop({
        ...defaults,
        model,
        beforeTool: async () => {
          calls++;
        },
      });
      await expect(loop.run({ prompt: "question" })).rejects.toThrow(/invalid input|validation|invalid arguments/i);
      expect(calls).toBe(0);
      expect(bodies).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it.each([
    { image: false, usage: undefined },
    { image: false, usage: { completion_tokens: 2 } },
    { image: true, usage: undefined },
    { image: true, usage: { prompt_tokens: 3 } },
  ])("never settles partial usage (image=$image, usage=$usage)", async ({ image, usage }) => {
    const first = toolRequest({ topic: "home" });
    first.usage = usage;
    const { model, bodies, close } = await fixture(first);
    try {
      const loop = createToolLoop({
        ...defaults,
        model,
        beforeModel: async ({ messages }) =>
          image
            ? [
                ...messages,
                { role: "user", content: [{ type: "file", data: new Uint8Array([0]), mediaType: "image/png" }] },
              ]
            : messages,
      });
      const result = await loop.run({ prompt: "question" });
      expect(bodies).toHaveLength(2);
      expect(result.tokens).toBeNull();
      expect(result.imageCallTokens).toBeNull();
    } finally {
      await close();
    }
  });
});
