import { afterEach, expect, it, vi } from "vitest";
import { INTENT_REGEX_TABLES } from "@pubky/bot-kit/nlq/intent-tables";
import { queryNlq } from "@pubky/bot-kit/nlq/service";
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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetScoutSchemaCacheForTests();
});

it.each([
  { route: "template", inCohort: true, attempts: [first], expected: 11 },
  { route: "repaired template", inCohort: true, attempts: [invalid, repair], expected: 18 },
  { route: "standalone planner", inCohort: false, attempts: [standalone], expected: 13 },
])("charges each model call once for a signed ask via the $route", async ({ inCohort, attempts, expected }) => {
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
  const out = await handlePubchiRequest("POST", "/v1/query", JSON.stringify({ request, body }), opts);
  expect(out.status).toBe(200);
  expect(generate).toHaveBeenCalledTimes(attempts.length);
  expect(scout).toHaveBeenCalledTimes(1);
  expect(budget.spent.get(`pubchi:${TEST_OWNER}`)).toBe(expected);
});
