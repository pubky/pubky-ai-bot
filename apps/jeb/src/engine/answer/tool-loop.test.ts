import { completionJson, startFakeOpenAI } from "../../../../../tests/fake-openai.js";
import { ModelRouteStats, withModelFallback, type Brain } from "@pubky/bot-kit/brain";
import { createOpenAICompatibleBrain } from "@pubky/bot-kit/brain/openai-compatible";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ModelMessage, ToolExecuteFunction, ToolSet } from "ai";
import type { ScreenFlag } from "@pubky/bot-kit/security/tool-screen";
import {
  createToolLoop,
  type KnowledgeFirstRoute,
  type ToolLoopGenerate,
  type ToolLoopGenerateResult,
  type ToolLoopSpec,
} from "./tool-loop.js";

const passthroughScreen = (value: unknown) => ({ value, flags: [] });

const compose = {
  fromEvidencePrompt: "Compose from the evidence gathered so far; say what you could not check.",
  deterministicText: "deterministic-compose",
};

function abortWait(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
  });
}

async function executeTool(tools: ToolSet | undefined, name: string, args: Record<string, unknown> = {}) {
  const execute = tools?.[name]?.execute as ToolExecuteFunction<Record<string, unknown>, unknown, unknown> | undefined;
  if (!execute) throw new Error(`Missing tool ${name}`);
  return execute(args, { toolCallId: name, messages: [], context: undefined });
}

function toolTurn(toolName: string, output: unknown, args: Record<string, unknown> = {}): ToolLoopGenerateResult {
  const toolCallId = toolName;
  return {
    text: "",
    toolCalls: [{ toolName, args }],
    toolResults: [{ toolName, toolCallId, output }],
    response: {
      messages: [
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input: args }] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId,
              toolName,
              output: { type: "json", value: JSON.parse(JSON.stringify(output)) },
            },
          ],
        },
      ],
    },
  };
}

function textResult(text: string, tokens = 2): ToolLoopGenerateResult {
  return {
    text,
    usage: { totalTokens: tokens },
    response: { messages: [{ role: "assistant", content: text }] },
  };
}

describe("createToolLoop", () => {
  it("runs beforeModel for initial, post-tool, and final compose calls", async () => {
    let modelCalls = 0;
    let beforeCalls = 0;
    const outputCaps: Array<number | undefined> = [];
    const generate: ToolLoopGenerate = async ({ tools, maxOutputTokens }) => {
      modelCalls += 1;
      outputCaps.push(maxOutputTokens);
      if (tools) {
        return toolTurn("post", await executeTool(tools, "post"));
      }
      return textResult("final-compose");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        post: { description: "post", parameters: z.object({}), execute: async () => ({ ok: true }) },
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      maxOutputTokens: 4_096,
      beforeModel: async () => {
        beforeCalls += 1;
      },
    });
    expect(await loop.run({ prompt: "inspect" })).toMatchObject({ text: "final-compose", hasEvidence: true });
    expect(modelCalls).toBe(3);
    expect(beforeCalls).toBe(3);
    expect(outputCaps).toEqual([4_096, 4_096, 4_096]);
  });

  it("adds multimodal evidence gathered from a tool to the next model step", async () => {
    let calls = 0;
    let pending = false;
    const seenMessages: unknown[] = [];
    const generate: ToolLoopGenerate = async ({ tools, messages }) => {
      calls += 1;
      seenMessages.push(messages);
      if (calls === 1) {
        if (!tools) throw new Error("post tool required");
        return toolTurn("post", await executeTool(tools, "post"));
      }
      return textResult("used-image");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        post: {
          description: "post",
          parameters: z.object({}),
          execute: async () => ({ attachments: ["public-image"] }),
        },
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 3 },
      afterTool: async () => {
        pending = true;
      },
      takeAdditionalMessages: () => {
        if (!pending) return [];
        pending = false;
        return [{ role: "user", content: [{ type: "text", text: "image evidence" }] }];
      },
    });
    expect((await loop.run({ prompt: "inspect" })).text).toBe("used-image");
    expect(JSON.stringify(seenMessages[1])).toContain("image evidence");
  });

  it("turns a tool throw into an in-band error result and continues the loop", async () => {
    const seenErrors: unknown[] = [];
    let calls = 0;
    const generate: ToolLoopGenerate = async ({ tools }) => {
      calls += 1;
      if (calls === 1) {
        const result = await executeTool(tools, "boom");
        seenErrors.push(result);
        return { ...toolTurn("boom", result), usage: { totalTokens: 3 } };
      }
      return textResult("recovered-after-tool-error", 4);
    };
    const boom: ToolLoopSpec = {
      description: "throws",
      parameters: z.object({}),
      execute: async () => {
        throw new Error("nexus down");
      },
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { boom },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 4 },
      identity: { systemPrompt: "You are a test bot." },
    });
    const out = await loop.run({ prompt: "call boom" });
    expect(seenErrors[0]).toEqual({ error: "nexus down" });
    expect(out.text).toBe("recovered-after-tool-error");
    expect(out.hasEvidence).toBe(false);
    expect(out.outcome).toBe("complete");
    expect(out.tokens).toBe(7);
    expect(out.toolTrace[0]).toEqual({ toolCalls: [{ name: "boom", args: {} }] });
    expect(calls).toBe(2);
  });

  it.each([
    ["no tool result", []],
    ["SDK-wrapped failure", [{ output: { error: "unavailable" } }]],
    ["SDK-wrapped empty knowledge", [{ output: { chunks: [] } }]],
    ["SDK-wrapped formatting residue", [{ output: { chunks: [{ content: "> [removed]." }] } }]],
  ])("still tries to compose after %s without claiming evidence", async (_, toolResults) => {
    const loop = createToolLoop({
      model: {
        generate: async ({ tools }) =>
          tools
            ? {
                text: "partial",
                toolCalls: [{ toolName: "optional", args: {} }],
                toolResults,
                response: { messages: [] },
              }
            : textResult("recovered"),
        temperature: 1,
      },
      tools: {},
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 1 },
    });
    expect(await loop.run({ prompt: "inspect" })).toMatchObject({ text: "recovered", hasEvidence: false });
  });

  it.each([
    ["residue only", [], false],
    ["mixed passages", [{ content: "復元" }], true],
  ] as const)(
    "filters optional knowledge before the SDK sends the next request with %s",
    async (_, valid, hasEvidence) => {
      const fake = await startFakeOpenAI({
        handler: (n) => ({
          json:
            n === 1
              ? completionJson("", {
                  toolCalls: [
                    {
                      id: "k1",
                      type: "function",
                      function: { name: "search_knowledge", arguments: '{"query":"help"}' },
                    },
                  ],
                })
              : completionJson("done"),
        }),
      });
      try {
        const loop = createToolLoop({
          model: createOpenAICompatibleBrain({ model: "gpt-4o-mini", apiKey: "sk-test", baseUrl: fake.url }),
          tools: { search_knowledge: knowledgeSpec([]) },
          screen: () => ({
            value: { chunks: [{ content: "> [removed].", source_url: "discarded-url" }, ...valid] },
            flags: [],
          }),
          knowledgeTool: (name) => name === "search_knowledge",
          compose,
          timeouts: { modelTimeoutMs: 5_000 },
          budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
        });
        const result = await loop.run({ prompt: "help" });
        expect(result).toMatchObject({ text: "done", hasEvidence });
        expect(fake.bodies).toHaveLength(2);
        const expected = hasEvidence ? { chunks: valid } : { error: "knowledge unavailable" };
        expect(fake.bodies[1].messages).toContainEqual(
          expect.objectContaining({ role: "tool", content: JSON.stringify(expected) }),
        );
      } finally {
        await new Promise<void>((resolve) => fake.server.close(() => resolve()));
      }
    },
  );

  it("distinguishes a reported zero from missing usage", async () => {
    const loop = createToolLoop({
      model: { temperature: 1, generate: async () => textResult("free", 0) },
      tools: {},
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 1 },
    });
    expect((await loop.run({ prompt: "inspect" })).tokens).toBe(0);
  });

  it("does not settle a partial total after a later model step times out", async () => {
    let calls = 0;
    const loop = createToolLoop({
      model: {
        temperature: 1,
        generate: async () => {
          calls += 1;
          if (calls === 1) return { ...textResult("", 5), toolCalls: [{ toolName: "lookup", args: {} }] };
          if (calls === 2) throw new DOMException("model timed out", "TimeoutError");
          return textResult("composed", 2);
        },
      },
      tools: {},
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
    });
    expect(await loop.run({ prompt: "inspect" })).toMatchObject({ text: "composed", tokens: null });
    expect(calls).toBe(3);
  });

  it("returns the deadline outcome when the per-step timeout fires", async () => {
    const generate: ToolLoopGenerate = async ({ abortSignal }) => abortWait(abortSignal);
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {},
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 40 },
      budgets: { answerBudgetMs: 10_000, toolMaxSteps: 3 },
      identity: { systemPrompt: "You are a test bot." },
    });
    const started = Date.now();
    const out = await loop.run({ prompt: "hang" });
    expect(out.outcome).toBe("deadline");
    expect(out.budgetExhausted).toBe(true);
    expect(out.hasEvidence).toBe(false);
    expect(out.text).toBe("");
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("stops with the budget outcome when the overall answer budget is exhausted", async () => {
    let calls = 0;
    const generate: ToolLoopGenerate = async () => {
      calls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {},
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 5_000 },
      budgets: { answerBudgetMs: 100, toolMaxSteps: 6 },
      identity: { systemPrompt: "You are a test bot." },
    });
    const out = await loop.run({ prompt: "budget" });
    expect(out.outcome).toBe("budget");
    expect(out.budgetExhausted).toBe(true);
    expect(out.hasEvidence).toBe(false);
    expect(out.text).toBe("");
    expect(out.toolTrace).toEqual([{ budget_exhausted: true }]);
    expect(calls).toBe(0);
  });
});

const GRAPH_TOOLS = ["get_topic_brief", "get_tag_landscape", "search_posts_by_tag", "get_post"] as const;

function knowledgeSpec(order: string[]): ToolLoopSpec {
  return {
    description: "knowledge",
    parameters: z.object({ query: z.string() }),
    execute: async () => {
      order.push("search_knowledge");
      return {
        chunks: [
          {
            content: "Knowledge excerpt",
            source_url:
              "https://github.com/BitcoinErrorLog/pubky-knowledge-base/blob/main/Explore/Vibes/Vibes%20Portal.md",
          },
        ],
      };
    },
  };
}

function graphSpec(name: string, order: string[]): ToolLoopSpec {
  return {
    description: name,
    parameters: z.object({}),
    execute: async () => {
      order.push(name);
      return { tool: name };
    },
  };
}

function route(allowGraphTools: boolean, query: string): KnowledgeFirstRoute {
  return {
    tool: "search_knowledge",
    args: { query },
    graphTools: GRAPH_TOOLS,
    allowGraphTools,
  };
}

describe("knowledge-first routing", () => {
  it.each([
    ["error", { error: "knowledge unavailable", reason: "private failure" }, "knowledge_unavailable"],
    ["empty", { chunks: [] }, "knowledge_empty"],
    ["screened away", { chunks: [], truncated: true }, "knowledge_unavailable"],
    ["missing payload", null, "knowledge_unavailable"],
    ["malformed payload", { chunks: "invalid" }, "knowledge_unavailable"],
    [
      "screening markers",
      { chunks: [{ content: "[redacted] [removed] [filtered] ...[truncated]" }] },
      "knowledge_unavailable",
    ],
    ["blank content", { chunks: [null, { content: "  " }] }, "knowledge_unavailable"],
    ["punctuation only", { chunks: [{ content: "…?! —" }] }, "knowledge_unavailable"],
    ["only a URL", { chunks: [{ source_url: "https://example.org" }] }, "knowledge_unavailable"],
    ["error with chunks", { error: "failure", chunks: [{ content: "ignored" }] }, "knowledge_unavailable"],
  ] as const)("stops before generation and compose for a screened %s result", async (_, value, outcome) => {
    let modelCalls = 0;
    const loop = createToolLoop({
      model: {
        generate: async () => {
          modelCalls++;
          return textResult("invented");
        },
        temperature: 1,
      },
      tools: { search_knowledge: knowledgeSpec([]) },
      screen: () => ({ value, flags: [] }),
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const result = await loop.run({ prompt: "What is Paykit?" });
    expect(modelCalls).toBe(0);
    expect(result).toMatchObject({ text: "", hasEvidence: false, tokens: 0, budgetExhausted: false, outcome });
    expect(result.toolTrace).toContainEqual({ knowledge: outcome });
    expect(JSON.stringify(result)).not.toMatch(/private failure|budget_exhausted/);
  });

  function sequencedSearch(results: unknown[], calls: { count: number }, delayMs = 0): ToolLoopSpec {
    return {
      description: "knowledge",
      parameters: z.object({ query: z.string() }),
      execute: async () => {
        const result = results[Math.min(calls.count, results.length - 1)];
        calls.count += 1;
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (result instanceof Error) throw result;
        return result;
      },
    };
  }

  const usable = { chunks: [{ content: "Paykit routes payments." }] };

  it.each([
    ["an error payload", { error: "knowledge unavailable", reason: "private failure" }],
    ["a thrown error", new Error("private failure")],
    ["a missing payload", null],
  ])("retries the required search once after %s and answers from the second result", async (_, first) => {
    const calls = { count: 0 };
    const requests: string[] = [];
    const loop = createToolLoop({
      model: {
        generate: async ({ messages }) => {
          requests.push(JSON.stringify(messages));
          return textResult("grounded");
        },
        temperature: 1,
      },
      tools: { search_knowledge: sequencedSearch([first, usable], calls) },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const result = await loop.run({ prompt: "What is Paykit?" });
    expect(calls.count).toBe(2);
    expect(result).toMatchObject({ text: "grounded", hasEvidence: true, outcome: "complete" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("Paykit routes payments.");
    expect(result.toolTrace.slice(0, 2)).toEqual([
      { toolCalls: [{ name: "search_knowledge", args: { query: "What is Paykit?" } }] },
      { knowledge_retry: "knowledge_unavailable" },
    ]);
    expect(JSON.stringify(result)).not.toContain("private failure");
  });

  it("keeps the fixed outcome and skips the model when the retry also fails", async () => {
    const calls = { count: 0 };
    let modelCalls = 0;
    const loop = createToolLoop({
      model: {
        generate: async () => {
          modelCalls += 1;
          return textResult("invented");
        },
        temperature: 1,
      },
      tools: {
        search_knowledge: sequencedSearch([{ error: "knowledge unavailable", reason: "private failure" }], calls),
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      knowledgeFirst: route(true, "Who built Paykit?"),
    });
    const result = await loop.run({ prompt: "Who built Paykit?" });
    expect(calls.count).toBe(2);
    expect(modelCalls).toBe(0);
    expect(result).toMatchObject({ text: "", hasEvidence: false, tokens: 0, outcome: "knowledge_unavailable" });
    expect(result.toolTrace).toEqual([
      { toolCalls: [{ name: "search_knowledge", args: { query: "Who built Paykit?" } }] },
      { knowledge_retry: "knowledge_unavailable" },
      { knowledge: "knowledge_unavailable" },
    ]);
    expect(JSON.stringify(result)).not.toContain("private failure");
  });

  it.each([
    ["no matches", { chunks: [] }, "knowledge_empty"],
    ["passages lost to screening", { chunks: [], truncated: true }, "knowledge_unavailable"],
    ["unusable passages", { chunks: [{ content: "[removed]." }] }, "knowledge_unavailable"],
  ] as const)("does not repeat a search that returned a result list with %s", async (_, value, outcome) => {
    const calls = { count: 0 };
    const loop = createToolLoop({
      model: { generate: async () => textResult("invented"), temperature: 1 },
      tools: { search_knowledge: sequencedSearch([value, usable], calls) },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const result = await loop.run({ prompt: "What is Paykit?" });
    expect(calls.count).toBe(1);
    expect(result).toMatchObject({ text: "", hasEvidence: false, outcome });
    expect(JSON.stringify(result.toolTrace)).not.toContain("knowledge_retry");
  });

  it("keeps the first failure when the retry runs out of time", async () => {
    let calls = 0;
    let modelCalls = 0;
    const loop = createToolLoop({
      model: {
        generate: async () => {
          modelCalls += 1;
          return textResult("invented");
        },
        temperature: 1,
      },
      tools: {
        search_knowledge: {
          description: "knowledge",
          parameters: z.object({ query: z.string() }),
          execute: async () => {
            calls += 1;
            if (calls === 1) return { error: "knowledge unavailable" };
            return new Promise(() => {});
          },
        },
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      // The compose reserve takes 500 ms of this budget, so the hanging retry is cut off after about 500 ms.
      budgets: { answerBudgetMs: 1_000, toolMaxSteps: 2 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const result = await loop.run({ prompt: "What is Paykit?" });
    expect(calls).toBe(2);
    expect(modelCalls).toBe(0);
    expect(result).toMatchObject({
      text: "",
      hasEvidence: false,
      tokens: 0,
      budgetExhausted: false,
      outcome: "knowledge_unavailable",
    });
  });

  it("keeps only usable Unicode passages for forced knowledge and the compose retry", async () => {
    const requests: string[] = [];
    const generate: ToolLoopGenerate = async ({ messages }) => {
      requests.push(JSON.stringify(messages));
      return textResult(requests.length === 1 ? "" : "done");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec([]) },
      screen: () => ({
        value: {
          chunks: [
            { content: "[filtered] [removed].", source_url: "discarded-url" },
            { content: "復元", source_url: "kept-url" },
            { content: "١٢٣" },
          ],
        },
        flags: [],
      }),
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 1 },
      knowledgeFirst: route(false, "How does recovery work?"),
    });
    const result = await loop.run({ prompt: "How does recovery work?" });
    expect(result).toMatchObject({ text: "done", hasEvidence: true });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toContain("復元");
      expect(request).toContain("kept-url");
      expect(request).toContain("١٢٣");
      expect(request).not.toMatch(/\[removed\]|discarded-url/);
    }
  });

  it("calls search_knowledge before a topic-brief and tag-landscape answer", async () => {
    const order: string[] = [];
    const offered: string[][] = [];
    const generate: ToolLoopGenerate = async ({ tools, messages }) => {
      offered.push(Object.keys(tools ?? {}));
      expect(JSON.stringify(messages)).toContain("search_knowledge");
      if (tools && "get_topic_brief" in tools) {
        await executeTool(tools, "get_topic_brief");
        await executeTool(tools, "get_tag_landscape");
        return {
          text: "",
          toolCalls: [
            { toolName: "get_topic_brief", args: { topic: "vibes" } },
            { toolName: "get_tag_landscape", args: { tag: "vibes" } },
          ],
          response: { messages: [{ role: "assistant", content: "" }] },
        };
      }
      return textResult("vibes-from-knowledge");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: knowledgeSpec(order),
        get_topic_brief: graphSpec("get_topic_brief", order),
        get_tag_landscape: graphSpec("get_tag_landscape", order),
        search_posts_by_tag: graphSpec("search_posts_by_tag", order),
        get_post: graphSpec("get_post", order),
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 4 },
      knowledgeTool: (name) => name === "search_knowledge",
      knowledgeFirst: route(false, "What vibes are on the vibes board?"),
    });
    const out = await loop.run({ prompt: "What vibes are on the vibes board?" });
    expect(order).toEqual(["search_knowledge"]);
    expect(out.text).toBe("vibes-from-knowledge");
    expect(out.toolTrace[0]).toEqual({
      toolCalls: [{ name: "search_knowledge", args: { query: "What vibes are on the vibes board?" } }],
    });
    expect(offered[0]).toContain("search_knowledge");
    expect(offered[0]).not.toContain("get_topic_brief");
    expect(offered[0]).not.toContain("get_tag_landscape");
  });

  it("calls search_knowledge before a tag-search and get_post answer", async () => {
    const order: string[] = [];
    const offered: string[][] = [];
    const generate: ToolLoopGenerate = async ({ tools }) => {
      offered.push(Object.keys(tools ?? {}));
      if (tools && "search_posts_by_tag" in tools) {
        await executeTool(tools, "search_posts_by_tag");
        await executeTool(tools, "get_post");
        return {
          text: "",
          toolCalls: [
            { toolName: "search_posts_by_tag", args: { tag: "vibes", limit: 10 } },
            { toolName: "get_post", args: { uri: "pubky://example" } },
          ],
          response: { messages: [{ role: "assistant", content: "" }] },
        };
      }
      return textResult("vibes-from-knowledge");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: knowledgeSpec(order),
        get_topic_brief: graphSpec("get_topic_brief", order),
        get_tag_landscape: graphSpec("get_tag_landscape", order),
        search_posts_by_tag: graphSpec("search_posts_by_tag", order),
        get_post: graphSpec("get_post", order),
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 4 },
      knowledgeFirst: route(false, "What vibes are on the vibes board?"),
    });
    const out = await loop.run({ prompt: "What vibes are on the vibes board?" });
    expect(order).toEqual(["search_knowledge"]);
    expect(out.text).toBe("vibes-from-knowledge");
    expect(offered[0]).not.toContain("search_posts_by_tag");
    expect(offered[0]).not.toContain("get_post");
  });

  it.each([
    "What is Pubky Passport and how does recovery work?",
    "What's new in pubky-app 1.11?",
    "What's the status of Paykit and Locks?",
    "What can I do on the Pubky Marketplace?",
  ])("calls search_knowledge before answering %s", async (question) => {
    const order: string[] = [];
    let sawKnowledge = false;
    const generate: ToolLoopGenerate = async ({ messages, tools }) => {
      sawKnowledge = JSON.stringify(messages).includes("search_knowledge");
      expect(tools && "get_post" in tools).toBe(false);
      return textResult("kept");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: knowledgeSpec(order),
        get_post: graphSpec("get_post", order),
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      knowledgeFirst: route(false, question),
    });
    expect((await loop.run({ prompt: question })).text).toBe("kept");
    expect(order).toEqual(["search_knowledge"]);
    expect(sawKnowledge).toBe(true);
  });

  it("runs graph tools only after search_knowledge when the ask is explicit", async () => {
    const order: string[] = [];
    const question = "Who tagged posts about Paykit?";
    let step = 0;
    const generate: ToolLoopGenerate = async ({ tools }) => {
      step += 1;
      expect(tools && "search_posts_by_tag" in tools).toBe(true);
      expect(tools && "get_tag_landscape" in tools).toBe(true);
      if (step === 1) {
        if (!tools) throw new Error("search tool required");
        const args = { tag: "paykit" };
        return toolTurn("search_posts_by_tag", await executeTool(tools, "search_posts_by_tag", args), args);
      }
      return textResult("tagged");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: knowledgeSpec(order),
        get_tag_landscape: graphSpec("get_tag_landscape", order),
        search_posts_by_tag: graphSpec("search_posts_by_tag", order),
        get_post: graphSpec("get_post", order),
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 3 },
      knowledgeFirst: route(true, question),
    });
    const out = await loop.run({ prompt: question });
    expect(order).toEqual(["search_knowledge", "search_posts_by_tag"]);
    expect(out.toolTrace[0]).toEqual({
      toolCalls: [{ name: "search_knowledge", args: { query: question } }],
    });
    expect(out.text).toBe("tagged");
  });

  it("screens the forced knowledge result and still runs the budget check first", async () => {
    const order: string[] = [];
    const flags: ScreenFlag[] = [];
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async ({ messages }) => {
      modelCalls += 1;
      expect(JSON.stringify(messages)).toContain("screened-knowledge");
      return textResult("after-screen");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: {
          description: "knowledge",
          parameters: z.object({ query: z.string() }),
          execute: async () => {
            order.push("search_knowledge");
            return { secret: "raw-knowledge" };
          },
        },
      },
      screen: () => ({
        value: { chunks: [{ content: "[removed] screened-knowledge" }] },
        flags: [{ tool: "search_knowledge", path: "secret", patterns: ["raw"], truncated: false }],
      }),
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const out = await loop.run({ prompt: "What is Paykit?" });
    flags.push(...out.screenFlags);
    expect(order).toEqual(["search_knowledge"]);
    expect(modelCalls).toBe(1);
    expect(flags).toEqual([{ tool: "search_knowledge", path: "secret", patterns: ["raw"], truncated: false }]);
    expect(out.text).toBe("after-screen");
  });

  it("does not call the model when the knowledge call hits the token budget", async () => {
    const order: string[] = [];
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async () => {
      modelCalls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec(order) },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      beforeTool: async () => {
        throw new Error("token budget exceeded");
      },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    await expect(loop.run({ prompt: "What is Paykit?" })).rejects.toThrow("token budget exceeded");
    expect(order).toEqual([]);
    expect(modelCalls).toBe(0);
  });

  it("does not call the model when the generation switch blocks the knowledge call", async () => {
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async () => {
      modelCalls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec([]) },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
      beforeTool: async () => {
        throw new Error("generation switch on");
      },
      knowledgeFirst: route(true, "Who tagged posts about Paykit?"),
    });
    await expect(loop.run({ prompt: "Who tagged posts about Paykit?" })).rejects.toThrow("generation switch on");
    expect(modelCalls).toBe(0);
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("knowledge-first answer budget boundary", () => {
  it.each([1, 400])("skips the forced call and the model when answerBudgetMs is %i", async (answerBudgetMs) => {
    const order: string[] = [];
    let beforeToolCalls = 0;
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async () => {
      modelCalls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec(order) },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 5_000 },
      budgets: { answerBudgetMs, toolMaxSteps: 4 },
      beforeTool: async () => {
        beforeToolCalls += 1;
      },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const out = await loop.run({ prompt: "What is Paykit?" });
    expect(order).toEqual([]);
    expect(beforeToolCalls).toBe(0);
    expect(modelCalls).toBe(0);
    expect(out.outcome).toBe("budget");
    expect(out.budgetExhausted).toBe(true);
    expect(out.hasEvidence).toBe(false);
    expect(out.text).toBe("");
    expect(out.toolTrace).toEqual([{ budget_exhausted: true }]);
  });

  it("cancels a hanging forced search_knowledge at the answer deadline and never calls the model", async () => {
    const hang = deferred<unknown>();
    let started = 0;
    let screened = 0;
    let afterToolCalls = 0;
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async () => {
      modelCalls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: {
          description: "knowledge",
          parameters: z.object({ query: z.string() }),
          execute: async () => {
            started += 1;
            return hang.promise;
          },
        },
      },
      screen: (value) => {
        screened += 1;
        return { value, flags: [] };
      },
      compose,
      timeouts: { modelTimeoutMs: 5_000 },
      // reserve = 500 ms, so the forced call gets the remaining ~200 ms of answer time.
      budgets: { answerBudgetMs: 700, toolMaxSteps: 4 },
      afterTool: async () => {
        afterToolCalls += 1;
      },
      knowledgeTool: (name) => name === "search_knowledge",
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const t0 = Date.now();
    const out = await loop.run({ prompt: "What is Paykit?" });
    const elapsed = Date.now() - t0;
    expect(started).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(600);
    expect(modelCalls).toBe(0);
    expect(out.outcome).toBe("deadline");
    expect(out.budgetExhausted).toBe(true);
    expect(out.hasEvidence).toBe(false);
    expect(out.text).toBe("");
    expect(out.knowledgeMs).toBeGreaterThanOrEqual(150);

    hang.resolve({ chunks: [{ source_url: "https://late.example" }] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screened).toBe(0);
    expect(afterToolCalls).toBe(0);
    expect(modelCalls).toBe(0);
  });

  it("bounds a hanging forced call by the per-step model timeout", async () => {
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async () => {
      modelCalls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: {
          description: "knowledge",
          parameters: z.object({ query: z.string() }),
          execute: () => new Promise<never>(() => {}),
        },
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 40 },
      budgets: { answerBudgetMs: 10_000, toolMaxSteps: 4 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const t0 = Date.now();
    const out = await loop.run({ prompt: "What is Paykit?" });
    expect(Date.now() - t0).toBeLessThan(400);
    expect(out.outcome).toBe("deadline");
    expect(modelCalls).toBe(0);
  });

  it("bounds a hanging beforeTool check on the forced call", async () => {
    const order: string[] = [];
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async () => {
      modelCalls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec(order) },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 40 },
      budgets: { answerBudgetMs: 10_000, toolMaxSteps: 4 },
      beforeTool: () => new Promise<never>(() => {}),
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const out = await loop.run({ prompt: "What is Paykit?" });
    expect(out.outcome).toBe("deadline");
    expect(order).toEqual([]);
    expect(modelCalls).toBe(0);
  });

  it("propagates caller abort during a hanging forced call", async () => {
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async () => {
      modelCalls += 1;
      return textResult("should-not-run");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: {
          description: "knowledge",
          parameters: z.object({ query: z.string() }),
          execute: () => new Promise<never>(() => {}),
        },
      },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 5_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 4 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 30);
    const t0 = Date.now();
    await expect(loop.run({ prompt: "What is Paykit?", abortSignal: caller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(Date.now() - t0).toBeLessThan(400);
    expect(modelCalls).toBe(0);
  });

  it("counts the forced call as one of toolMaxSteps", async () => {
    const order: string[] = [];
    const offered: Array<string[] | undefined> = [];
    const generate: ToolLoopGenerate = async ({ tools }) => {
      offered.push(tools ? Object.keys(tools) : undefined);
      return textResult("composed");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec(order) },
      screen: passthroughScreen,
      compose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 1 },
      knowledgeFirst: route(false, "What is Paykit?"),
    });
    const out = await loop.run({ prompt: "What is Paykit?" });
    expect(order).toEqual(["search_knowledge"]);
    expect(offered).toEqual([undefined]);
    expect(out.text).toBe("composed");
    expect(out.hasEvidence).toBe(true);
  });
});

describe("evidence composition retry", () => {
  const honestCompose = {
    fromEvidencePrompt: "Compose from the evidence.",
    deterministicText: "I gathered evidence, but answer composition failed or timed out. Please retry.",
  };

  it("retries once with evidence when the first compose attempt times out", async () => {
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async ({ abortSignal, messages }) => {
      modelCalls += 1;
      if (modelCalls === 1) return abortWait(abortSignal);
      expect(JSON.stringify(messages)).toContain("Required knowledge evidence");
      expect(JSON.stringify(messages)).toContain("source_url");
      return textResult("composed-on-retry");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec([]) },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 40 },
      budgets: { answerBudgetMs: 500, toolMaxSteps: 1 },
      knowledgeFirst: route(false, "How does recovery work?"),
    });

    const out = await loop.run({ prompt: "How does recovery work?" });
    expect(modelCalls).toBe(2);
    expect(out.text).toBe("composed-on-retry");
    expect(out.tokens).toBeNull();
  });

  it("composes on the fallback model after a slow primary, before the fallback window opens", async () => {
    const asked: Array<string | null> = [];
    const brain = (name: string, generate: ToolLoopGenerate): Brain => ({
      generate: (args) => {
        asked.push(args.tools ? null : name);
        return generate(args);
      },
      temperature: 1,
      capabilities: {
        name,
        providerId: "test",
        supportsTools: true,
        supportsImages: false,
        maxContextTokens: 1_000,
        samplingDefaults: { temperature: 1 },
      },
    });
    const model = withModelFallback(
      brain("slow", async ({ abortSignal }) => abortWait(abortSignal)),
      brain("spare", async () => textResult("composed by the spare model")),
      { primaryTimeoutMs: 60_000, stats: new ModelRouteStats() },
    );
    const loop = createToolLoop({
      model,
      tools: { search_knowledge: knowledgeSpec([]) },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 90_000 },
      budgets: { answerBudgetMs: 1_000, toolMaxSteps: 1 },
      knowledgeFirst: route(false, "How does recovery work?"),
    });

    const out = await loop.run({ prompt: "How does recovery work?" });
    expect(asked).toEqual(["slow", "spare"]);
    expect(out.text).toBe("composed by the spare model");
  });

  it.each([
    ["a refused key", 401, "fallback", ["primary"]],
    ["a bad request", 400, "fallback", ["primary"]],
    ["an outage of both models", 503, "fallback", ["primary", "fallback"]],
    ["a refused key without a fallback model", 401, null, ["primary"]],
    ["a bad request without a fallback model", 400, null, ["primary"]],
    ["a redirect without a fallback model", 302, null, ["primary"]],
  ])("does not ask again after the route settled %s", async (_name, status, spare, expected) => {
    const composed: unknown[] = [];
    const fake = await startFakeOpenAI({
      handler: (_call, body) => {
        composed.push(body.model);
        return {
          status,
          json: { error: { message: "refused", type: "error" } },
        };
      },
    });
    try {
      const brain = (model: string) =>
        createOpenAICompatibleBrain({ model, apiKey: "sk-test", baseUrl: fake.url, temperature: 1 });
      const loop = createToolLoop({
        model: withModelFallback(brain("primary"), spare === null ? null : brain(spare), {
          primaryTimeoutMs: 60_000,
          stats: new ModelRouteStats(),
        }),
        tools: { search_knowledge: knowledgeSpec([]) },
        screen: passthroughScreen,
        compose: honestCompose,
        timeouts: { modelTimeoutMs: 5_000 },
        budgets: { answerBudgetMs: 20_000, toolMaxSteps: 1 },
        knowledgeFirst: route(false, "How does recovery work?"),
      });
      const out = await loop.run({ prompt: "How does recovery work?" });
      expect(composed).toEqual(expected);
      expect(out.text).toBe(honestCompose.deterministicText);
      expect(out.toolTrace).toContainEqual({ compose_failed: "error" });
    } finally {
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    }
  });

  it("keeps the source of every later passage the second attempt gets", async () => {
    const source = (search: number, n: number) => `https://docs.example/${search}/${"path-".repeat(8)}${n}`;
    let searches = 0;
    let retry = "";
    const loop = createToolLoop({
      model: {
        generate: async ({ tools, messages }) => {
          if (tools) {
            const args = { query: "q" };
            return toolTurn("search_knowledge", await executeTool(tools, "search_knowledge", args), args);
          }
          const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
          if (!text.includes("Required knowledge evidence")) return textResult("");
          retry = text;
          return textResult("composed");
        },
        temperature: 1,
      },
      tools: {
        search_knowledge: {
          description: "knowledge",
          parameters: z.object({ query: z.string() }),
          execute: async () => {
            searches += 1;
            return {
              chunks: [1, 2, 3].map((n) => ({
                content: `passage ${searches}.${n} ${"y".repeat(2_520)}`,
                source_url: source(searches, n),
              })),
            };
          },
        },
      },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 4 },
      knowledgeFirst: route(false, "How does recovery work?"),
      knowledgeTool: (name) => name === "search_knowledge",
    });
    await loop.run({ prompt: "How does recovery work?" });
    const kept = [...retry.matchAll(/passage (\d)\.(\d) /g)].map((m) => source(Number(m[1]), Number(m[2])));
    expect(kept.length).toBeGreaterThanOrEqual(9);
    for (const url of kept) expect(retry).toContain(`"${url}"`);
  });

  it("shows no claim without its source when one step makes far too many searches", async () => {
    const calls = Array.from({ length: 45 }, (_, n) => ({
      id: `call-${n}`,
      type: "function",
      function: { name: "search_knowledge", arguments: JSON.stringify({ query: `q${n}` }) },
    }));
    let retry = "";
    const fake = await startFakeOpenAI({
      handler: (_call, body) => {
        const text = JSON.stringify(body.messages);
        if (text.includes("Required knowledge evidence")) {
          retry = (body.messages as Array<{ content: string }>).at(-1)?.content ?? "";
          return { json: completionJson("composed") };
        }
        const asked = text.includes("call-44");
        return {
          json: asked ? completionJson("") : completionJson("", { toolCalls: calls }),
        };
      },
    });
    let searches = 0;
    try {
      const loop = createToolLoop({
        model: createOpenAICompatibleBrain({ model: "m", apiKey: "sk-test", baseUrl: fake.url, temperature: 1 }),
        tools: {
          search_knowledge: {
            description: "knowledge",
            parameters: z.object({ query: z.string() }),
            execute: async () => {
              searches += 1;
              const source_url = `https://docs.example/${"path/".repeat(33)}${searches}`;
              return { chunks: [{ content: `claim ${searches} ${"y".repeat(2_240)}`, source_url }] };
            },
          },
        },
        screen: passthroughScreen,
        compose: honestCompose,
        timeouts: { modelTimeoutMs: 5_000 },
        budgets: { answerBudgetMs: 30_000, toolMaxSteps: 2 },
        knowledgeFirst: route(false, "How does recovery work?"),
        knowledgeTool: (name) => name === "search_knowledge",
      });
      await loop.run({ prompt: "How does recovery work?" });
    } finally {
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    }
    const later = retry.slice(retry.indexOf("Later evidence"));
    const claims = [...later.matchAll(/claim (\d+) /g)].map((match) => match[1]);
    expect(claims.length).toBeGreaterThan(10);
    for (const n of claims) expect(later).toMatch(new RegExp(`path/${n}"`));
    expect(later).toMatch(/\d+ more results had no room\.$/);
    expect(later.slice(later.indexOf("\n") + 1).length).toBeLessThanOrEqual(24_000);
  });

  it("returns an honest fallback after both compose attempts fail", async () => {
    let modelCalls = 0;
    const generate: ToolLoopGenerate = async ({ abortSignal }) => {
      modelCalls += 1;
      return abortWait(abortSignal);
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: knowledgeSpec([]) },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 30 },
      budgets: { answerBudgetMs: 500, toolMaxSteps: 1 },
      knowledgeFirst: route(false, "How does recovery work?"),
    });

    const out = await loop.run({ prompt: "How does recovery work?" });
    expect(modelCalls).toBe(2);
    expect(out.text).toBe(honestCompose.deterministicText);
    expect(out.toolTrace).toContainEqual({ compose_failed: "timeout" });
    expect(out.text).not.toContain("graph evidence");
    expect(out.text).not.toContain("narrower cut");
  });

  it.each([
    ["error", () => Promise.reject(new Error("insufficient credits"))],
    ["empty", () => Promise.resolve(textResult(" "))],
  ] as const)("records why composing failed without the provider's message: %s", async (reason, compose) => {
    const generate: ToolLoopGenerate = async ({ tools }) => {
      if (!tools) return compose();
      return toolTurn("later", await executeTool(tools, "later", { step: 1 }), { step: 1 });
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: knowledgeSpec([]),
        later: {
          description: "later",
          parameters: z.object({ step: z.number() }),
          execute: async () => ({ ok: true }),
        },
      },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 100 },
      budgets: { answerBudgetMs: 2_000, toolMaxSteps: 1 },
      knowledgeFirst: route(false, "How does recovery work?"),
    });

    const out = await loop.run({ prompt: "How does recovery work?" });
    expect(out.text).toBe(honestCompose.deterministicText);
    expect(out.toolTrace).toContainEqual({ compose_failed: reason });
    expect(JSON.stringify(out.toolTrace)).not.toContain("credits");
  });

  it("gives the second attempt the whole required search and the start of every later search", async () => {
    const chunk = (text: string) => ({ content: text, source_url: "https://example.com/doc" });
    let searches = 0;
    let retry = "";
    const search: ToolLoopSpec = {
      description: "knowledge",
      parameters: z.object({ query: z.string() }),
      execute: async () => {
        searches += 1;
        if (searches > 1)
          return { chunks: [chunk(`later search ${searches} best passage`), chunk("x".repeat(20_000))] };
        return { chunks: [chunk("y".repeat(15_000)), chunk("last passage of the required search")] };
      },
    };
    const generate: ToolLoopGenerate = async ({ tools, messages }) => {
      if (tools)
        return toolTurn("search_knowledge", await executeTool(tools, "search_knowledge", { query: "q" }), {
          query: "q",
        });
      const text = JSON.stringify(messages);
      if (!text.includes("Required knowledge evidence")) return textResult("");
      retry = text;
      return textResult("composed");
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: { search_knowledge: search },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 4 },
      knowledgeFirst: route(false, "How does recovery work?"),
      knowledgeTool: (name) => name === "search_knowledge",
    });

    const out = await loop.run({ prompt: "How does recovery work?" });
    expect(out.text).toBe("composed");
    expect(retry).toContain("last passage of the required search");
    for (const n of [2, 3, 4]) expect(retry).toContain(`later search ${n} best passage`);
    expect(retry.length).toBeLessThan(60_000);
  });

  /** Runs a loop whose first compose attempt is blank and returns what the second one is sent. */
  async function secondAttempt(opts: { query?: string; prompt?: string; result?: unknown; image?: boolean }) {
    let retry = "";
    const loop = createToolLoop({
      model: {
        generate: async ({ messages }) => {
          const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
          if (!text.includes("Required knowledge evidence")) return textResult("");
          retry = text;
          return textResult("composed");
        },
        temperature: 1,
      },
      tools: {
        search_knowledge: {
          description: "knowledge",
          parameters: z.object({ query: z.string() }),
          execute: async () =>
            opts.result ?? { chunks: [{ content: "passage", source_url: "https://example.com/doc" }] },
        },
      },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 1 },
      knowledgeFirst: route(false, opts.query ?? "How does recovery work?"),
      takeAdditionalMessages: () =>
        opts.image
          ? [{ role: "user", content: [{ type: "file", data: new Uint8Array([1]), mediaType: "image/png" }] }]
          : [],
    });
    expect((await loop.run({ prompt: opts.prompt ?? "How does recovery work?" })).text).toBe("composed");
    return retry;
  }

  it("keeps every required passage in the second attempt when the question is very long", async () => {
    const chunks = Array.from({ length: 7 }, (_, i) => ({
      content: `passage ${i} ${"y".repeat(3_000)}`,
      source_url: "u",
    }));
    const retry = await secondAttempt({ query: "q".repeat(25_000), result: { chunks } });
    for (const { content } of chunks) expect(retry).toContain(content);
    expect(retry).not.toContain("q".repeat(1_001));
  });

  it("sends the required search once in the second attempt", async () => {
    const retry = await secondAttempt({});
    expect(retry.split("https://example.com/doc")).toHaveLength(2);
  });

  it("tells the second attempt about images it does not get", async () => {
    expect(await secondAttempt({ image: true })).toContain("say that you could not look at it this time");
    expect(await secondAttempt({})).not.toContain("Images were attached");
  });

  it("never cuts a character in half", async () => {
    for (const shift of ["", "a"]) {
      const retry = await secondAttempt({
        prompt: shift + "😀".repeat(5_000),
        query: shift + "😀".repeat(5_000),
        result: {
          chunks: [{ content: `Passage ${shift}${"😀".repeat(20_000)}`, source_url: "https://example.com/doc" }],
        },
      });
      // Half of a character pair, high or low.
      expect(retry).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });

  it("retains forced knowledge after later tool steps and accounts for a blank compose response", async () => {
    let loopSteps = 0;
    let composeCalls = 0;
    const generate: ToolLoopGenerate = async ({ tools, messages }) => {
      if (tools) {
        loopSteps += 1;
        const args = { step: loopSteps };
        return { ...toolTurn("later", await executeTool(tools, "later", args), args), usage: { totalTokens: 1 } };
      }
      composeCalls += 1;
      if (composeCalls === 1) return textResult("", 7);
      const retryContext = JSON.stringify(messages);
      expect(retryContext).toContain("Required knowledge evidence");
      expect(retryContext).toContain("source_url");
      return textResult("composed-after-blank", 2);
    };
    const loop = createToolLoop({
      model: { generate, temperature: 1 },
      tools: {
        search_knowledge: knowledgeSpec([]),
        later: {
          description: "later evidence",
          parameters: z.object({}),
          execute: async () => ({ later: loopSteps }),
        },
      },
      screen: passthroughScreen,
      compose: honestCompose,
      timeouts: { modelTimeoutMs: 2_000 },
      budgets: { answerBudgetMs: 30_000, toolMaxSteps: 10 },
      knowledgeFirst: route(false, "How does recovery work?"),
      beforeModel: async ({ messages }) =>
        [
          ...messages,
          { role: "user", content: [{ type: "file", data: new Uint8Array([0]), mediaType: "image/png" }] },
        ] as ModelMessage[],
    });

    const out = await loop.run({ prompt: "How does recovery work?" });
    expect(loopSteps).toBe(9);
    expect(composeCalls).toBe(2);
    expect(out.text).toBe("composed-after-blank");
    expect(out.tokens).toBe(18);
    expect(out.imageCallTokens).toBe(18);
  });
});

it("runs the OpenAI-compatible Brain through Jeb’s tool loop", async () => {
  const fake = await startFakeOpenAI();
  try {
    const brain = createOpenAICompatibleBrain({
      model: "gpt-4o-mini",
      apiKey: "sk-test",
      baseUrl: fake.url,
      temperature: 1,
    });
    const loop = createToolLoop({
      model: brain,
      tools: {},
      screen: passthroughScreen,
      compose: { fromEvidencePrompt: "compose", deterministicText: "det" },
      timeouts: { modelTimeoutMs: 5_000 },
      budgets: { answerBudgetMs: 10_000, toolMaxSteps: 1 },
    });
    const result = await loop.run({ prompt: "hello" });
    expect(result.text).toBe("fake-answer");
    expect(result.outcome).toBe("complete");
  } finally {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
  }
});
