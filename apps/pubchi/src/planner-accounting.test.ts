import { afterEach, expect, it, vi } from "vitest";
import { nlqResult } from "@pubky/bot-kit";
import { runAsk } from "./ask.js";
import { log } from "@pubky/bot-kit/log";
import { INTENT_REGEX_TABLES } from "@pubky/bot-kit/nlq/intent-tables";
import { queryNlq } from "@pubky/bot-kit/nlq/service";
import { ScoutToolError } from "@pubky/bot-kit/scout/client";
import { resetScoutSchemaCacheForTests, setActiveScoutSchemaForTests } from "@pubky/bot-kit/scout/schema-cache";
import { loadGoldenScoutGraph } from "@pubky/bot-kit/scout/schema-model";
import { memoryTokenBudget } from "./budget.js";
import { handlePubchiRequest } from "./http.js";
import { testTenant, baseListenOpts, dummyNlqOpts, signedRequest, TEST_NOW, TEST_OWNER } from "./test-helpers.js";

const until = TEST_NOW * 1000;
const template = JSON.stringify({
  kind: "template",
  tool: "rank_users",
  params: { metric: "followers" },
  scope: {
    window: { since_ms: until - 7 * 86_400_000, until_ms: until, source: "default", label: "last 7 days" },
    graph: { kind: "whole_graph" },
  },
});

const first = { text: template, tokens: 11 };
const invalid = { text: "invalid JSON", tokens: 11 };
const repair = { text: template, tokens: 7 };
const standalone = {
  text: JSON.stringify({ tool: "rank_users", args: { metric: "followers" }, confidence: 1 }),
  tokens: 13,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetScoutSchemaCacheForTests();
});

function signedAsk(inCohort = true, attempts: (typeof first)[] = []) {
  vi.stubEnv("PUBCHI_PLANNER_ENABLED", "1");
  setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live");
  const budget = memoryTokenBudget({ dailyCeiling: 10_000, perRequestCap: 10_000 });
  // Empty results keep the response deterministic, so only the planner uses the model.
  const scout = vi.fn<() => Promise<unknown>>(async () => ({ envelope: { results: [], count: 0, truncated: false } }));
  const opts = baseListenOpts({
    budget,
    plannerCohort: () => inCohort,
    nlq: queryNlq,
    nlqOpts: {
      ...dummyNlqOpts(),
      tables: INTENT_REGEX_TABLES,
      pool: { query: async () => ({ rows: [{ n: "0" }] }) } as never,
      client: { query: scout } as never,
    },
  });
  const generate = vi.spyOn(opts.brain, "generate");
  for (const { text, tokens } of attempts) {
    generate.mockResolvedValueOnce({ text, response: { messages: [] }, usage: { totalTokens: tokens } });
  }
  const body = { question: "Could you please give me an unusual leaderboard for discussion?" };
  const request = signedRequest("ask", body, "b2".repeat(32));
  return {
    scout,
    generate,
    execute: () => handlePubchiRequest("POST", "/v1/query", JSON.stringify({ request, body }), opts),
    spent: () => budget.spent.get(`pubchi:${TEST_OWNER}`),
  };
}

it.each([
  { route: "template", inCohort: true, attempts: [first], expected: 11 },
  { route: "repaired template", inCohort: true, attempts: [invalid, repair], expected: 18 },
  { route: "standalone planner", inCohort: false, attempts: [standalone], expected: 13 },
])("charges each model call once for a signed ask via the $route", async ({ inCohort, attempts, expected }) => {
  const { generate, scout, execute, spent } = signedAsk(inCohort, attempts);
  const info = vi.spyOn(log, "info");
  const out = await execute();
  expect(out.status).toBe(200);
  expect(generate).toHaveBeenCalledTimes(attempts.length);
  expect(scout).toHaveBeenCalledTimes(1);
  expect(spent()).toBe(expected);
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({ event: "pubchi_ask", planner_tokens: expected, summary_tokens: 0 }),
    "pubchi ask",
  );
});

it.each(["feed", "template"])("keeps the repair breakdown when a %s returns early", async (kind) => {
  vi.stubEnv("PUBCHI_FEED_PROPOSAL_V2", "1");
  const feed = JSON.stringify({
    kind: "feed",
    spec: {
      name: "Bitcoin scaling",
      icon: "bitcoin",
      feed: { tags: ["bitcoin"], reach: "wot", layout: "wide", sort: "recent" },
    },
  });
  const { generate, scout, execute, spent } = signedAsk(true, [
    invalid,
    kind === "feed" ? { ...repair, text: feed } : repair,
  ]);
  scout.mockRejectedValueOnce(new ScoutToolError("QUERY_TIMEOUT", "timed out"));
  const info = vi.spyOn(log, "info");
  expect((await execute()).status).toBe(200);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(scout).toHaveBeenCalledTimes(kind === "feed" ? 0 : 1);
  expect(spent()).toBe(18);
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "pubchi_ask",
      plan_kind: kind,
      repair_tokens: 7,
      cost_breakdown: expect.objectContaining({ planner: 11, repair: 7, composition: 0 }),
    }),
    "pubchi ask",
  );
});

it("charges the lost primary prompt and measured fallback once for a signed ask", async () => {
  const { generate, execute, spent } = signedAsk();
  generate.mockResolvedValueOnce({
    text: template,
    response: { messages: [] },
    usage: {},
    fallbackUsage: { totalTokens: 23 },
  });
  expect((await execute()).status).toBe(200);
  expect(generate).toHaveBeenCalledTimes(1);
  const chars = generate.mock.calls[0][0].messages.reduce((n, m) => n + m.content.length, 0);
  expect(spent()).toBe(Math.ceil(chars / 4) + 23);
});

it.each([
  { route: "repaired template", inCohort: true, attempts: [invalid, repair], expected: 18 },
  { route: "standalone plan", inCohort: false, attempts: [standalone], expected: 13 },
])("keeps $route costs when Scout outlives the ask deadline", async ({ inCohort, attempts, expected }) => {
  vi.useFakeTimers({ now: TEST_NOW * 1000 });
  const { generate, scout, execute, spent } = signedAsk(inCohort, attempts);
  scout.mockImplementationOnce(() => new Promise(() => {}));
  const response = execute();
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await response).status).toBe(503);
  expect(generate).toHaveBeenCalledTimes(attempts.length);
  expect(scout).toHaveBeenCalledTimes(1);
  expect(spent()).toBe(expected);
});

it("preserves a failed first plan when its repair outlives the ask deadline", async () => {
  vi.useFakeTimers({ now: TEST_NOW * 1000 });
  const { generate, execute, spent } = signedAsk(true, [invalid]);
  generate.mockImplementationOnce(() => new Promise(() => {}));
  const response = execute();
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await response).status).toBe(503);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(spent()).toBe(invalid.tokens);
});

const nestedFeedBody = { question: "Make a bitcoin feed" };
const nestedFeedPlan = () =>
  nlqResult({
    outcome: "ok",
    reason: "feed",
    intent: "answer",
    planKind: "feed",
    brainTokens: 11,
    feed: { name: "", icon: "bitcoin", feed: { reach: "wot", layout: "wide", sort: "recent" } },
  });

it("bounds an invalid nested draft retry by the original ask deadline", async () => {
  vi.stubEnv("PUBCHI_FEED_PROPOSAL_V2", "1");
  vi.useFakeTimers({ now: TEST_NOW * 1000 });
  const budget = memoryTokenBudget({ dailyCeiling: 10_000, perRequestCap: 10_000 });
  const opts = baseListenOpts({
    budget,
    nlq: async () => {
      await new Promise((resolve) => setTimeout(resolve, 29_900));
      return nestedFeedPlan();
    },
  });
  const generate = vi.spyOn(opts.brain, "generate").mockImplementationOnce(() => new Promise(() => {}));
  const info = vi.spyOn(log, "info");
  const response = handlePubchiRequest(
    "POST",
    "/v1/query",
    JSON.stringify({
      body: nestedFeedBody,
      request: signedRequest("ask", nestedFeedBody, "b3".repeat(32)),
    }),
    opts,
  );
  await vi.advanceTimersByTimeAsync(29_999);
  expect(generate).toHaveBeenCalledTimes(1);
  const { abortSignal, messages } = generate.mock.calls[0][0];
  const prompt = Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
  expect(abortSignal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(abortSignal.aborted).toBe(true);
  expect((await response).status).toBe(200);
  expect(budget.spent.get(`pubchi:${TEST_OWNER}`)).toBe(11 + prompt);
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "pubchi_ask",
      summary_tokens: 0,
      cost_breakdown: expect.objectContaining({ planner: 11, feed: prompt, composition: 0 }),
    }),
    "pubchi ask",
  );
  expect(vi.getTimerCount()).toBe(0);
});

it("skips the nested retry once the planner has exhausted the wall clock", async () => {
  vi.stubEnv("PUBCHI_FEED_PROPOSAL_V2", "1");
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const opts = baseListenOpts();
  const generate = vi.spyOn(opts.brain, "generate");
  const out = await runAsk({
    tenant: testTenant(),
    body: nestedFeedBody,
    now: TEST_NOW,
    runId: "expired",
    nlqOpts: dummyNlqOpts(),
    brain: opts.brain,
    nlq: async () => {
      clock.mockReturnValue(30_000);
      return nestedFeedPlan();
    },
  });
  expect(out).toMatchObject({ ok: true, settlementTokens: 11 });
  expect(generate).not.toHaveBeenCalled();
});

it.each([
  { runId: "valid", charge: 1 },
  { runId: "invalid id", charge: 0 },
])("keeps the model-free minimum separate after validation ($runId)", async ({ runId, charge }) => {
  const info = vi.spyOn(log, "info");
  const opts = baseListenOpts();
  const generate = vi.spyOn(opts.brain, "generate");
  const out = await runAsk({
    tenant: testTenant(),
    body: { question: "Which parameters can a feed use?" },
    now: TEST_NOW,
    runId,
    nlq: queryNlq,
    nlqOpts: dummyNlqOpts(),
    brain: opts.brain,
  });
  expect(out.settlementTokens).toBe(charge);
  expect(out).toMatchObject(charge ? { ok: true } : { ok: false, code: "SCHEMA_INVALID" });
  expect(generate).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "pubchi_ask",
      summary_tokens: 0,
      budget_requested: charge,
      error_code: charge ? null : "SCHEMA_INVALID",
      cost_breakdown: { planner: 0, repair: 0, composition: 0, feed: 0, web: 0, knowledge: 0, minimum: charge },
    }),
    "pubchi ask",
  );
});

it("attributes a lost repair to the repair attempt when the planner returns before the deadline", async () => {
  const { generate, execute, spent } = signedAsk(true, [invalid]);
  generate.mockImplementationOnce(async ({ onPossibleSpend }) => {
    onPossibleSpend?.();
    throw new Error("repair response lost");
  });
  const info = vi.spyOn(log, "info");
  await execute();
  expect(generate).toHaveBeenCalledTimes(2);
  const messages = generate.mock.calls[1][0].messages;
  const estimate = Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
  expect(spent()).toBe(Math.min(10_000, invalid.tokens + estimate));
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "pubchi_ask",
      planner_tokens: invalid.tokens + estimate,
      interrupted_planner_tokens: estimate,
      repair_tokens: estimate,
      cost_breakdown: expect.objectContaining({ planner: invalid.tokens, repair: estimate, composition: 0 }),
    }),
    "pubchi ask",
  );
});

it.each([false, true])("ignores a late planner repair even with possible spend = %s", async (possibleSpend) => {
  vi.useFakeTimers({ now: TEST_NOW * 1000 });
  const { generate, scout, execute, spent } = signedAsk(true, [invalid]);
  generate.mockImplementationOnce(async ({ onPossibleSpend }) => {
    if (possibleSpend) onPossibleSpend?.();
    await new Promise((resolve) => setTimeout(resolve, 30_100));
    return { text: template, response: { messages: [] }, usage: { totalTokens: 20_000 } };
  });
  const info = vi.spyOn(log, "info");
  const response = execute();
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await response).status).toBe(503);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(generate.mock.calls[1][0].abortSignal.aborted).toBe(true);
  const messages = generate.mock.calls[1][0].messages;
  const estimate = possibleSpend ? Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4) : 0;
  const expected = Math.min(10_000, 11 + estimate);
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "pubchi_planner_interrupted",
      completed_tokens: 11,
      estimated_prompt_tokens: estimate,
    }),
    "pubchi planning interrupted",
  );
  expect(spent()).toBe(expected);
  await vi.advanceTimersByTimeAsync(100);
  expect(scout).not.toHaveBeenCalled();
  expect(spent()).toBe(expected);
  const charges = info.mock.calls.filter(([record]) => (record as { event?: string }).event === "pubchi_budget");
  expect(charges).toHaveLength(1);
  expect(charges[0][0]).toMatchObject({ budget_settled: expected });
});

it.each([true, false])("replaces the active planner estimate with completed usage (cohort %s)", async (cohort) => {
  const { generate, execute, spent } = signedAsk(cohort);
  const attempt = cohort ? first : standalone;
  generate.mockImplementationOnce(async ({ onPossibleSpend }) => {
    onPossibleSpend?.();
    return { text: attempt.text, response: { messages: [] }, usage: { totalTokens: attempt.tokens } };
  });
  expect((await execute()).status).toBe(200);
  expect(spent()).toBe(attempt.tokens);
});

it.each([true, false])("counts an interrupted planner prompt once (cohort %s)", async (cohort) => {
  const { generate, execute, spent } = signedAsk(cohort);
  generate.mockImplementationOnce(async ({ onPossibleSpend }) => {
    onPossibleSpend?.();
    throw new Error("response lost");
  });
  await execute();
  const prompt = Math.ceil(generate.mock.calls[0][0].messages.reduce((n, m) => n + m.content.length, 0) / 4);
  expect(spent()).toBe(Math.min(10_000, prompt));
});
