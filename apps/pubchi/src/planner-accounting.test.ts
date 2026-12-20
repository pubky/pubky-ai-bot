import { afterEach, expect, it, vi } from "vitest";
import { log } from "@pubky/bot-kit/log";
import { INTENT_REGEX_TABLES } from "@pubky/bot-kit/nlq/intent-tables";
import { queryNlq } from "@pubky/bot-kit/nlq/service";
import { ScoutToolError } from "@pubky/bot-kit/scout/client";
import { resetScoutSchemaCacheForTests, setActiveScoutSchemaForTests } from "@pubky/bot-kit/scout/schema-cache";
import { loadGoldenScoutGraph } from "@pubky/bot-kit/scout/schema-model";
import { memoryTokenBudget } from "./budget.js";
import { handlePubchiRequest } from "./http.js";
import { baseListenOpts, dummyNlqOpts, signedRequest, TEST_NOW, TEST_OWNER } from "./test-helpers.js";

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
