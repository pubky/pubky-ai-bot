import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { executeConversationalPlan, executeTrendingFallback } from "./plan-executor.js";
import { AdmissionDeadlineError, ScoutCallBudgetError, ScoutCallMeter } from "@pubky/bot-kit/scout/budget";
import type { RemoteKnowledgePayload } from "@pubky/bot-kit/knowledge/remote-client";
import { ScoutToolError } from "@pubky/bot-kit/scout/client";
import { renderExecutionWindow } from "./execution-scope.js";

const scope = {
  window: {
    since_ms: 1_694_000_000_000,
    until_ms: 1_694_604_800_000,
    source: "explicit" as const,
    label: "last 7 days",
  },
  graph: { kind: "whole_graph" as const },
};
const firstUser = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u";

async function emptyKnowledge(): Promise<RemoteKnowledgePayload> {
  return { audience: "public", chunks: [], truncated: false };
}

function meter(opts: { calls?: number; ms?: number } = {}) {
  const instance = new ScoutCallMeter();
  for (let i = 0; i < (opts.calls ?? 0); i += 1) instance.record(0);
  if (opts.ms) instance.record(opts.ms);
  return instance;
}

describe("typed plan executor", () => {
  it("resolves the top tagger reference into composed Cypher", async () => {
    const captured: Record<string, unknown> = {};
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      composedCypherEnabled: true,
      schema: {},
      composer: {
        composeCypher(input) {
          Object.assign(captured, input);
          return {
            ok: true,
            cypher: "MATCH (u:User {id:$user}) RETURN u.id LIMIT 10",
            params: input.params,
            limit: 10,
            anchors: ["user"],
          };
        },
        revalidateResolvedParams() {},
      },
      tools: {
        rank_users: {
          parameters: z.object({ metric: z.string() }),
          execute: async () => ({ users: [{ pubky: firstUser }] }),
        },
        query_graph: {
          parameters: z.object({ cypher: z.string(), params: z.record(z.string(), z.unknown()), limit: z.number() }),
          execute: async (args) => ({ results: [{ label: "tag", count: 3 }], args }),
        },
      },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
          {
            id: "s2",
            action: {
              kind: "cypher",
              query: "MATCH (u:User {id:$user}) RETURN u.id LIMIT 10",
              params: { user: { from_step: "s1", path: "users[0].pubky" } },
              rationale: "tag breakdown",
              scope,
            },
          },
        ],
        scope,
      },
    });
    expect(result.complete).toBe(true);
    expect(captured.tenant).toEqual({ owner: firstUser });
    expect(captured.scopeKind).toBe("whole_graph");
    expect((captured.params as Record<string, unknown>).user).toBe(firstUser);
  });

  it("returns partial evidence and marks an incomplete chain", async () => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {
        rank_users: {
          parameters: z.object({ metric: z.string() }),
          execute: async () => ({ users: [{ pubky: firstUser }] }),
        },
        get_user_tags: {
          parameters: z.object({ pubky: z.string() }),
          execute: async () => {
            throw new ScoutToolError("QUERY_TIMEOUT", "timed out");
          },
        },
      },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
          {
            id: "s2",
            action: {
              kind: "template",
              tool: "get_user_tags",
              params: { pubky: { from_step: "s1", path: "users[0].pubky" } },
              scope,
            },
          },
        ],
        scope,
      },
    });
    expect(result.complete).toBe(false);
    expect(result.failedStep).toBe("s2");
    expect(result.results).toHaveLength(1);
    expect(result.scope.complete).toBe(false);
    expect(result.message).toBe(
      "I completed step 1 (ranked taggers) but step 2 (their tags) timed out; I can't answer the second part yet.",
    );
  });

  it("names the failed third part for a three-step chain", async () => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      composedCypherEnabled: true,
      schema: {},
      composer: {
        composeCypher: () => ({
          ok: true,
          cypher: "MATCH (u:User) RETURN u.id LIMIT 1",
          params: {},
          limit: 1,
          anchors: [],
        }),
        revalidateResolvedParams() {},
      },
      tools: {
        rank_users: {
          parameters: z.object({ metric: z.string() }),
          execute: async () => ({ users: [{ pubky: firstUser }] }),
        },
        get_user_tags: {
          parameters: z.object({ pubky: z.string() }),
          execute: async () => ({ tags: [{ label: "bitcoin" }] }),
        },
        query_graph: {
          parameters: z.object({ cypher: z.string(), params: z.record(z.string(), z.unknown()), limit: z.number() }),
          execute: async () => {
            throw new ScoutToolError("QUERY_TIMEOUT", "timed out");
          },
        },
      },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
          {
            id: "s2",
            action: {
              kind: "template",
              tool: "get_user_tags",
              params: { pubky: { from_step: "s1", path: "users[0].pubky" } },
              scope,
            },
          },
          {
            id: "s3",
            action: {
              kind: "cypher",
              query: "MATCH (u:User) RETURN u.id LIMIT 1",
              params: {},
              rationale: "follow-up",
              scope,
            },
          },
        ],
        scope,
      },
    });
    expect(result.failedStep).toBe("s3");
    expect(result.message).toContain("the third part yet");
  });

  it("keeps partial evidence and names the failed step when the Scout budget aborts", async () => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {
        rank_users: {
          parameters: z.object({ metric: z.string() }),
          execute: async () => ({ users: [{ pubky: firstUser }] }),
        },
        get_user_tags: {
          parameters: z.object({ pubky: z.string() }),
          execute: async () => {
            throw new ScoutCallBudgetError("SCOUT_CALL_CAP");
          },
        },
      },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
          {
            id: "s2",
            action: {
              kind: "template",
              tool: "get_user_tags",
              params: { pubky: { from_step: "s1", path: "users[0].pubky" } },
              scope,
            },
          },
        ],
        scope,
      },
    });
    expect(result.results).toHaveLength(1);
    expect(result.failureCode).toBe("SCOUT_CALL_CAP");
    expect(result.message).toBe(
      "I completed step 1 (ranked taggers) but step 2 (their tags) couldn't be completed; I can't answer the second part yet.",
    );
  });

  it("keeps composed Cypher disabled when its rollout flag is unset", async () => {
    delete process.env.PUBCHI_COMPOSED_CYPHER_ENABLED;
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {},
      plan: {
        kind: "cypher",
        query: "MATCH (u:User {id:$owner}) RETURN u.id LIMIT 1",
        params: {},
        rationale: "test",
        scope,
      },
    });
    expect(result.kind).toBe("cypher");
    expect(result.failureCode).toBe("COMPOSER_DISABLED");
    expect(result.message).toBe("I couldn't make a safe read-only query for that request. I did not run it.");
  });

  it("hands every budget the time the ask has left", async () => {
    const remainingMs = () => 1_234;
    const allow = vi.fn<(owner: string, left?: () => number) => Promise<boolean>>(async () => false);
    const search = vi.fn<(query: string, k?: number, left?: () => number) => Promise<unknown>>(async () => ({
      error: "WEB_BUDGET",
    }));
    const run = (plan: Record<string, unknown>) =>
      executeConversationalPlan({
        owner: firstUser,
        nowMs: scope.window.until_ms,
        meter: meter(),
        composedCypherEnabled: true,
        composedQueryBudget: { allow },
        knowledgeBudget: { allow },
        knowledge: { search: vi.fn<() => never>() } as never,
        webSearch: { search },
        remainingMs,
        tools: {},
        plan,
      });
    const query = "MATCH (u:User {id:$owner}) RETURN u.id LIMIT 1";
    expect(await run({ kind: "cypher", query, params: {}, rationale: "test", scope })).toMatchObject({
      failureCode: "COMPOSER_COST",
    });
    expect(await run({ kind: "knowledge", query: "what is pubky" })).toMatchObject({ failureCode: "KNOWLEDGE_BUDGET" });
    expect(await run({ kind: "web", query: "bitcoin news" })).toMatchObject({ failureCode: "WEB_BUDGET" });
    expect(allow.mock.calls).toEqual([
      [firstUser, remainingMs],
      [firstUser, remainingMs],
    ]);
    expect(search).toHaveBeenCalledExactlyOnceWith("bitcoin news", 5, remainingMs);
  });

  it("reports an upstream failure when the time runs out during admission", async () => {
    // Not "too broad" and not "sources unavailable": the ask itself is over.
    const late = async (): Promise<never> => {
      throw new AdmissionDeadlineError();
    };
    const run = (plan: Record<string, unknown>) =>
      executeConversationalPlan({
        owner: firstUser,
        nowMs: scope.window.until_ms,
        meter: meter(),
        composedCypherEnabled: true,
        composedQueryBudget: { allow: late },
        knowledgeBudget: { allow: late },
        knowledge: { search: vi.fn<() => never>() } as never,
        webSearch: { search: late },
        tools: {},
        plan,
      });
    const query = "MATCH (u:User {id:$owner}) RETURN u.id LIMIT 1";
    for (const plan of [
      { kind: "cypher", query, params: {}, rationale: "test", scope },
      { kind: "knowledge", query: "what is pubky" },
      { kind: "web", query: "bitcoin news" },
    ]) {
      const failed = await run(plan);
      expect(failed, plan.kind).toMatchObject({ complete: false, results: [], failureCode: "upstream_error" });
      expect(failed.message, plan.kind).toBeUndefined();
    }
  });

  it("starts no further step of a chain once the time is spent", async () => {
    let left = 1_000;
    const execute = vi.fn<() => Promise<unknown>>(async () => ({ topics: ["bitcoin"] }));
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      knowledgeBudget: { allow: async () => true },
      knowledge: {
        search: async () => {
          left = 0;
          return { chunks: [{ title: "Pubky", url: "https://example.com", snippet: "Text" }], truncated: false };
        },
      } as never,
      remainingMs: () => left,
      tools: { rank_users: { parameters: { safeParse: (data) => ({ success: true, data }) }, execute } },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "knowledge", query: "what is pubky", k: 1 } },
          { id: "s2", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
        ],
        scope,
      },
    });
    expect(result).toMatchObject({ complete: false, failedStep: "s2", failureCode: "upstream_error" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("separates a spent composed budget from a budget that could not be read", async () => {
    const run = (allow: () => Promise<boolean>) =>
      executeConversationalPlan({
        owner: firstUser,
        nowMs: scope.window.until_ms,
        meter: meter(),
        composedCypherEnabled: true,
        composedQueryBudget: { allow },
        tools: {},
        plan: {
          kind: "cypher",
          query: "MATCH (u:User {id:$owner}) RETURN u.id LIMIT 1",
          params: {},
          rationale: "test",
          scope,
        },
      });
    expect(await run(async () => false)).toMatchObject({
      failureCode: "COMPOSER_COST",
      message: "That graph question is too broad to run safely. Choose a smaller window, fewer hops, or one metric.",
    });
    // No copy: the service maps a bare failure code to an upstream failure.
    const failed = await run(async () => {
      throw new Error("connection terminated");
    });
    expect(failed).toMatchObject({ kind: "cypher", complete: false, results: [], failureCode: "upstream_error" });
    expect(failed.message).toBeUndefined();
    // A database error keeps its SQLSTATE as the code and still carries no copy.
    const refused = await run(async () => {
      throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    });
    expect(refused).toMatchObject({ complete: false, results: [], failureCode: "57P01" });
    expect(refused.message).toBeUndefined();
  });

  it("derives scope from executed parameters, not from the model's plan label", async () => {
    const executedSince = scope.window.until_ms - 30 * 24 * 60 * 60 * 1000;
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {
        rank_users: {
          parameters: z.object({
            metric: z.string(),
            time_range: z.object({ since: z.number(), until: z.number() }),
            graph_scope: z.object({ pubky: z.string() }),
          }),
          execute: async () => ({ users: [] }),
        },
      },
      plan: {
        kind: "template",
        tool: "rank_users",
        params: {
          metric: "tags_applied",
          time_range: { since: executedSince, until: scope.window.until_ms },
          graph_scope: { pubky: firstUser },
        },
        scope: {
          window: { ...scope.window, label: "all time, whole graph", since_ms: 0 },
          graph: { kind: "whole_graph" },
        },
      },
    });
    expect(result.scope.time).toMatchObject({
      since_ms: executedSince,
      until_ms: scope.window.until_ms,
      label: renderExecutionWindow({ since_ms: executedSince, until_ms: scope.window.until_ms }),
      source: "explicit",
    });
    expect(result.scope.graph).toEqual({ kind: "owner_network" });
  });

  it("treats an empty chain step as returned-nothing failure", async () => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {
        rank_users: {
          parameters: z.object({ metric: z.string() }),
          execute: async () => ({ users: [{ pubky: firstUser }] }),
        },
        get_user_tags: {
          parameters: z.object({ pubky: z.string() }),
          execute: async () => ({ tags: [] }),
        },
      },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
          {
            id: "s2",
            action: {
              kind: "template",
              tool: "get_user_tags",
              params: { pubky: { from_step: "s1", path: "users[0].pubky" } },
              scope,
            },
          },
        ],
        scope,
      },
    });
    expect(result.failureCode).toBe("EMPTY_RESULT");
    expect(result.message).toBe(
      "I completed step 1 (ranked taggers) but step 2 (their tags) returned nothing; I can't answer the second part yet.",
    );
  });

  it("names a failed first lookup and its failure class", async () => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {
        rank_users: {
          parameters: z.object({ metric: z.string() }),
          execute: async () => {
            throw new ScoutToolError("QUERY_TIMEOUT", "timed out");
          },
        },
      },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
          { id: "s2", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
        ],
        scope,
      },
    });
    expect(result.message).toBe("I couldn't complete the first lookup (ranked taggers): it timed out.");
  });

  it("names an unsafe chain-step rejection", async () => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {
        rank_users: {
          parameters: z.object({ metric: z.string() }),
          execute: async () => ({ users: [{ pubky: firstUser }] }),
        },
        get_user_tags: {
          parameters: z.object({ pubky: z.string() }),
          execute: async () => ({ error: "QUERY_REJECTED" }),
        },
      },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "template", tool: "rank_users", params: { metric: "tags_applied" }, scope } },
          {
            id: "s2",
            action: {
              kind: "template",
              tool: "get_user_tags",
              params: { pubky: { from_step: "s1", path: "users[0].pubky" } },
              scope,
            },
          },
        ],
        scope,
      },
    });
    expect(result.message).toBe(
      "I completed step 1 (ranked taggers) but step 2 (their tags) was rejected as unsafe; I can't answer the second part yet.",
    );
  });

  it("falls back from empty emerging topics to most-used tags", async () => {
    const out = await executeTrendingFallback({
      emergingTopics: async () => ({ topics: [] }),
      compose: async () => ({ tags: [{ label: "bitcoin", count: 4 }] }),
    });
    expect(out.summary).toContain("most used this week");
    expect(out.summary).not.toContain("rising");
  });

  it("executes bounded knowledge and web actions without Scout", async () => {
    const knowledge = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {},
      knowledge: {
        search: async (query, k) => ({
          audience: "public",
          chunks: [
            {
              title: query,
              url: "https://docs.pubky.app/",
              source_id: "docs",
              corpus_version: "1",
              snippet: "Pubky docs",
            },
          ],
          truncated: k === 6,
        }),
      },
      plan: { kind: "knowledge", query: "Explain Pubky", k: 6 },
    });
    const web = await executeConversationalPlan({
      owner: firstUser,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {},
      webSearch: {
        search: async () => ({ results: [{ title: "Pubky", url: "https://pubky.app/", snippet: "Pubky" }] }),
      },
      plan: { kind: "web", query: "Pubky news", k: 5 },
    });
    expect(knowledge.tools).toEqual(["knowledge"]);
    expect(web.tools).toEqual(["web"]);
    expect(knowledge.scope.graph.kind).toBe("none");
    expect(web.scope.graph.kind).toBe("none");
  });

  it("blocks owner-context markers before knowledge or web retrieval", async () => {
    const queries: string[] = [];
    const ownerContext = "<owner_context>\nAbout: OWNER_MARKER_7X9 homeservers\n</owner_context>";
    const blockedQueries = [
      "OWNER_MARKER_7X9 homeservers",
      "ＯＷＮＥＲ＿ＭＡＲＫＥＲ＿７Ｘ９",
      "owner marker 7x9",
      "marker_7x9",
    ];
    for (const query of blockedQueries) {
      const blocked = await executeConversationalPlan({
        owner: firstUser,
        ownerContext,
        nowMs: scope.window.until_ms,
        meter: meter(),
        tools: {},
        knowledge: {
          search: async (value) => {
            queries.push(value);
            return emptyKnowledge();
          },
        },
        plan: { kind: "knowledge", query, k: 1 },
      });
      expect(blocked.message).toBe("I can't use your private notes in an outside search.");
    }
    const distinctive = await executeConversationalPlan({
      owner: firstUser,
      ownerContext: "<owner_context>\nAbout: My private constellation is nebula-7x9.\n</owner_context>",
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {},
      knowledge: {
        search: async (query) => {
          queries.push(query);
          return emptyKnowledge();
        },
      },
      plan: { kind: "knowledge", query: "constellation is nebula", k: 1 },
    });
    const benign = await executeConversationalPlan({
      owner: firstUser,
      ownerContext,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {},
      knowledge: {
        search: async (query) => {
          queries.push(query);
          return emptyKnowledge();
        },
      },
      plan: { kind: "knowledge", query: "homeservers", k: 1 },
    });
    expect(distinctive.message).toBe("I can't use your private notes in an outside search.");
    expect(queries).toEqual(["homeservers"]);
    expect(benign.tools).toEqual(["knowledge"]);
  });

  it("does not block ordinary phrase overlap but blocks distinctive shingles", async () => {
    const runKnowledge = (ownerContext: string, query: string, userText = "") =>
      executeConversationalPlan({
        owner: firstUser,
        ownerContext,
        userText,
        nowMs: scope.window.until_ms,
        meter: meter(),
        tools: {},
        knowledge: { search: emptyKnowledge },
        plan: { kind: "knowledge", query, k: 1 },
      });

    expect(
      (await runKnowledge("<owner_context>\nAbout: I love bitcoin\n</owner_context>", "do you love bitcoin")).tools,
    ).toEqual(["knowledge"]);
    expect(
      (
        await runKnowledge(
          "<owner_context>\nAbout: Ask me about skiing trips\n</owner_context>",
          "best skiing trips in japan",
        )
      ).tools,
    ).toEqual(["knowledge"]);
    expect(
      (
        await runKnowledge(
          "<owner_context>\nAbout: This contains a secretmarker9 in a long sentence\n</owner_context>",
          "secretmar",
        )
      ).message,
    ).toBe("I can't use your private notes in an outside search.");
    expect(
      (await runKnowledge("<owner_context>\nAbout: öwnër markër 7x9\n</owner_context>", "owner marker 7x9")).message,
    ).toBe("I can't use your private notes in an outside search.");
  });

  it("blocks invisible-character and token-splitting owner-context bypasses", async () => {
    const runKnowledge = (ownerContext: string, query: string) =>
      executeConversationalPlan({
        owner: firstUser,
        ownerContext,
        nowMs: scope.window.until_ms,
        meter: meter(),
        tools: {},
        knowledge: { search: emptyKnowledge },
        plan: { kind: "knowledge", query, k: 1 },
      });

    for (const [ownerContext, query] of [
      ["<owner_context>\nAbout: secret\u00ADmarker9\n</owner_context>", "secretmarker9"],
      ["<owner_context>\nAbout: secretmarker9\n</owner_context>", "secret\u00ADmarker9"],
      ["<owner_context>\nAbout: secret\u2060marker9\n</owner_context>", "secretmarker9"],
      ["<owner_context>\nAbout: 7x9\n</owner_context>", "7 x 9"],
      ["<owner_context>\nAbout: TurnMarkerZQ9\n</owner_context>", "turn marker zq9"],
    ]) {
      expect((await runKnowledge(ownerContext, query)).message).toBe(
        "I can't use your private notes in an outside search.",
      );
    }
  });

  it("does not treat short numbers or years as distinctive owner tokens", async () => {
    const runKnowledge = (ownerContext: string, query: string) =>
      executeConversationalPlan({
        owner: firstUser,
        ownerContext,
        nowMs: scope.window.until_ms,
        meter: meter(),
        tools: {},
        knowledge: { search: emptyKnowledge },
        plan: { kind: "knowledge", query, k: 1 },
      });

    expect(
      (await runKnowledge("<owner_context>\nAbout: I run 5k every morning\n</owner_context>", "best 5k races in osaka"))
        .tools,
    ).toEqual(["knowledge"]);
    expect(
      (await runKnowledge("<owner_context>\nAbout: I joined in 2017\n</owner_context>", "bitcoin price 2017")).tools,
    ).toEqual(["knowledge"]);
    expect((await runKnowledge("<owner_context>\nAbout: marker_7x9\n</owner_context>", "7x9")).message).toBe(
      "I can't use your private notes in an outside search.",
    );
  });

  it.each([
    [
      "allows user-requested interest terms",
      "I follow Lightning and Bitcoin development",
      "What is the latest news about the Lightning Network this week?",
      "Lightning Network news this week",
      true,
    ],
    [
      "blocks owner-only interest terms",
      "I follow Lightning and Bitcoin development",
      "what's new in payments?",
      "Lightning Network news",
      false,
    ],
    [
      "allows a marker the user typed",
      "OWNER_MARKER_7X9",
      "what is OWNER_MARKER_7X9?",
      "OWNER_MARKER_7X9 meaning",
      true,
    ],
    [
      "blocks a completed private whole field",
      "my yacht sunk near ibiza",
      "search for my yacht",
      "my yacht sunk near ibiza salvage",
      false,
    ],
    [
      "allows a whole field the user typed",
      "my yacht sunk near ibiza",
      "my yacht sunk near ibiza — any news?",
      "my yacht sunk near ibiza salvage",
      true,
    ],
  ])("%s", async (_name, about, question, query, allowed) => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      ownerContext: `<owner_context>\nAbout: ${about}\n</owner_context>`,
      userText: question,
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {},
      knowledge: { search: emptyKnowledge },
      plan: { kind: "knowledge", query, k: 1 },
    });
    expect(result.tools).toEqual(allowed ? ["knowledge"] : []);
    expect(result.message).toBe(allowed ? undefined : "I can't use your private notes in an outside search.");
  });

  it("subtracts only user turns from the conversation window", async () => {
    const run = (userText: string) =>
      executeConversationalPlan({
        owner: firstUser,
        ownerContext: "<owner_context>\nAbout: OWNER_MARKER_7X9\n</owner_context>",
        userText,
        nowMs: scope.window.until_ms,
        meter: meter(),
        tools: {},
        knowledge: { search: emptyKnowledge },
        plan: { kind: "knowledge", query: "OWNER_MARKER_7X9 homeservers", k: 1 },
      });
    expect((await run("What is OWNER_MARKER_7X9?")).tools).toEqual(["knowledge"]);
    expect((await run("What is homeservers?")).message).toBe("I can't use your private notes in an outside search.");
  });

  it("does not execute an answer after a blocked web step", async () => {
    const result = await executeConversationalPlan({
      owner: firstUser,
      ownerContext: "<owner_context>\nAbout: OWNER_MARKER_7X9\n</owner_context>",
      userText: "tell me about homeservers",
      nowMs: scope.window.until_ms,
      meter: meter(),
      tools: {},
      webSearch: { search: async () => ({ results: [] }) },
      plan: {
        kind: "chain",
        steps: [
          { id: "s1", action: { kind: "web", query: "OWNER_MARKER_7X9 homeservers", k: 1 } },
          { id: "s2", action: { kind: "answer", text: "answer", basis: "model", reason: "conversational" } },
        ],
        scope,
      },
    });
    expect(result.tools).toEqual([]);
    expect(result.scope.graph.kind).toBe("none");
    expect(result.message).toBe("I can't use your private notes in an outside search.");
  });
});
