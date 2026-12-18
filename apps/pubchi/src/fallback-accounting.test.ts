import { expect, it, vi } from "vitest";
import { z } from "zod";
import { nlqResult } from "@pubky/bot-kit";
import { completionJson } from "../../../tests/fake-openai.js";
import { withModelFallback } from "@pubky/bot-kit/brain/fallback";
import { createOpenAICompatibleBrain, type BrainFetch } from "@pubky/bot-kit/brain/openai-compatible";
import { modelPlanPubchi } from "@pubky/bot-kit/nlq/model-planner";
import { memoryTokenBudget } from "./budget.js";
import { handlePubchiRequest } from "./http.js";
import { baseListenOpts, signedRequest, TEST_NOW, TEST_OWNER } from "./test-helpers.js";

function routedBrain(primary: "lost" | "rejected", text: string) {
  const model = (name: string, fetchImpl: BrainFetch) =>
    createOpenAICompatibleBrain({ model: name, apiKey: "test", baseUrl: "http://127.0.0.1:9/v1", fetchImpl });
  const fallback = vi.fn<BrainFetch>(async () =>
    Response.json({
      ...completionJson(text),
      usage: { prompt_tokens: 400, completion_tokens: 120, total_tokens: 520 },
    }),
  );
  const brain = withModelFallback(
    model("first", async () => {
      if (primary === "lost") throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return Response.json({ error: "busy" }, { status: 503 });
    }),
    model("second", fallback),
  );
  const budget = memoryTokenBudget({ dailyCeiling: 10_000, perRequestCap: 10_000 });
  function checkCharge() {
    expect(fallback).toHaveBeenCalledTimes(1);
    const spent = budget.spent.get(`pubchi:${TEST_OWNER}`);
    if (primary === "lost") expect(spent).toBeGreaterThan(520);
    else expect(spent).toBe(520);
  }
  return { brain, budget, checkCharge };
}

function payload(body: unknown) {
  return JSON.stringify({ request: signedRequest("ask", body, "a5".repeat(32)), body });
}

it("carries fallback usage into a successful NLQ plan", async () => {
  const { brain } = routedBrain("lost", '{"tool":"rank_users","args":{"metric":"followers"},"confidence":0.9}');
  const plan = await modelPlanPubchi({
    brain,
    question: "Who has the most followers?",
    tools: { rank_users: { parameters: z.object({ metric: z.literal("followers") }) } },
  });
  expect(plan.ok).toBe(true);
  expect(plan.consumedTokens).toBeGreaterThan(520);
});

it.each([
  { primary: "lost", text: '{"items":[{"label":"lightning","rationale":"Public evidence.","evidence_indexes":[0]}]}' },
  { primary: "lost", text: "invalid JSON" },
  { primary: "rejected", text: '{"items":[]}' },
] as const)(
  "settles tag suggestions after a $primary primary with fallback output $text",
  async ({ primary, text }) => {
    const { brain, budget, checkCharge } = routedBrain(primary, text);
    const id = "0035NV17R994G";
    const uri = `pubky://${TEST_OWNER}/pub/social/v1/posts/${id}`;
    const body = { question: "Suggest tags for this post", target: { kind: "post", uri } };
    const out = await handlePubchiRequest(
      "POST",
      "/v1/query",
      payload(body),
      baseListenOpts({
        budget,
        brain,
        nexus: {
          post: async () => ({
            details: { content: "Target post", id, indexed_at: TEST_NOW, author: TEST_OWNER, kind: "note", uri },
            tags: [{ label: "bitcoin", taggers: [] }],
          }),
          userDetails: async () => null,
          userTags: async () => [],
          influencers: async () => [],
          hotTags: async () => [],
          searchTags: async () => [],
        },
        reader: {
          getJson: async () => {
            throw new Error("unexpected read");
          },
          readPublicTargetSnapshot: async () => ({ kind: "post", postKind: "note", content: "Target post" }),
        },
      }),
    );
    expect(out.status).toBe(200);
    checkCharge();
  },
);

it.each(["lost", "rejected"] as const)(
  "settles the NLQ planner after a %s primary even on early error",
  async (primary) => {
    const { brain, budget, checkCharge } = routedBrain(primary, '{"tool":null}');
    const body = { question: "find something unsupported" };
    const out = await handlePubchiRequest(
      "POST",
      "/v1/query",
      payload(body),
      baseListenOpts({
        budget,
        brain,
        nlq: async (_request, opts) => {
          const plan = await modelPlanPubchi({ brain: opts.brain, question: body.question, tools: {} });
          return nlqResult({
            outcome: "tool_error",
            reason: "no route",
            intent: "answer",
            brainTokens: plan.consumedTokens,
          });
        },
      }),
    );
    expect(out.body).toEqual({ error: "UPSTREAM_UNAVAILABLE" });
    checkCharge();
  },
);
