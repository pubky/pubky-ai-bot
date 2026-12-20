import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedDraftV2Schema, parseFeedProposalV1, PHASE0_BUDGETS } from "@pubky/pubchi-schemas";
import { ModelRouteStats, withModelFallback } from "@pubky/bot-kit/brain/fallback";
import { createOpenAICompatibleBrain, type BrainFetch } from "@pubky/bot-kit/brain/openai-compatible";
import type { Brain } from "@pubky/bot-kit/brain/types";
import { estimateInputTokens, runFeed } from "./feed.js";
import { countingBrain, TEST_NOW, TWO_HOP_BITCOIN_FEED, testTenant } from "./test-helpers.js";

describe("runFeed", () => {
  beforeEach(() => {
    process.env.PUBCHI_FEED_PROPOSAL_V2 = "1";
  });

  afterEach(() => {
    delete process.env.PUBCHI_FEED_PROPOSAL_V2;
  });

  const v2 = (overrides: Record<string, unknown> = {}) => ({
    name: "Bitcoin feed",
    icon: "bitcoin",
    feed: {
      tags: ["bitcoin"],
      domain_tags: ["technology"],
      reach: "all",
      sort: "recent",
      layout: "columns",
      ...overrides,
    },
    mapping: { status: "exact", unmapped: [] },
    warnings: [],
  });

  async function runV2(question: string, feed: Record<string, unknown> = {}) {
    const brain = countingBrain(() => JSON.stringify(v2(feed)));
    const out = await runFeed({
      tenant: testTenant(),
      body: { question, proposal_version: 2 },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out.ok).toBe(true);
    if (!out.ok || out.result.version !== 2) throw new Error("expected v2 proposal");
    return out.result;
  }

  it.each([
    ["tags", "bitcoin energy", { tags: ["bitcoin", "energy"] }],
    ["domain tags", "technology domain", { domain_tags: ["technology"] }],
    ["following reach", "following reach", { reach: "following" }],
    ["followers reach", "followers reach", { reach: "followers" }],
    ["friends reach", "friends reach", { reach: "friends" }],
    ["all reach", "all reach", { reach: "all" }],
    ["wot reach", "wot reach", { reach: "wot" }],
    ["me reach", "me reach", { reach: "me" }],
    ["recent sort", "recent sort", { sort: "recent" }],
    ["popularity sort", "popularity sort", { sort: "popularity" }],
    ["columns layout", "columns layout", { layout: "columns" }],
    ["wide layout", "wide layout", { layout: "wide" }],
    ["visual layout", "visual layout", { layout: "visual" }],
    ["list layout", "list layout", { layout: "list" }],
    ["short content", "short content", { content: "short" }],
    ["long content", "long content", { content: "long" }],
    ["image content", "image content", { content: "image" }],
    ["video content", "video content", { content: "video" }],
    ["link content", "link content", { content: "link" }],
    ["file content", "file content", { content: "file" }],
    ["collection content", "collection content", { content: "collection" }],
  ])("accepts %s", async (_label, question, feed) => {
    const result = await runV2(question, feed);
    expect(result.version).toBe(2);
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])("estimates usage for invalid counters (%s)", async (promptTokens) => {
    const { brain } = countingBrain(() => JSON.stringify(v2()));
    const original = brain.generate;
    brain.generate = async (args) => ({ ...(await original(args)), usage: { promptTokens, completionTokens: 1 } });
    const outcome = await runFeed({
      tenant: testTenant(),
      body: { question: "bitcoin", proposal_version: 2 },
      now: TEST_NOW,
      brain,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.usage?.estimated).toBe(true);
    expect(outcome.usage?.promptTokens).toBeGreaterThan(1);
    expect(outcome.settlementTokens).toBe(outcome.usage!.promptTokens + outcome.usage!.completionTokens);
  });

  it("settles a lost primary prompt plus the fallback and includes both in feed telemetry", async () => {
    const { brain } = countingBrain(() => JSON.stringify(v2()));
    const original = brain.generate;
    let prompt = 0;
    brain.generate = async (args) => {
      prompt = Math.ceil(args.messages.reduce((n, m) => n + m.content.length, 0) / 4);
      return { ...(await original(args)), usage: {}, fallbackUsage: { promptTokens: 5, completionTokens: 3 } };
    };
    const outcome = await runFeed({
      tenant: testTenant(),
      body: { question: "bitcoin", proposal_version: 2 },
      now: TEST_NOW,
      brain,
    });
    expect(outcome).toMatchObject({
      ok: true,
      settlementTokens: prompt + 8,
      usage: { promptTokens: prompt + 5, completionTokens: 3, estimated: true },
    });
  });

  it("omits content for all content and preserves name/icon", async () => {
    const result = await runV2("all content", { content: undefined });
    expect(result).toMatchObject({ version: 2, feed: { name: "Bitcoin feed", icon: "bitcoin" } });
    expect(result.feed.feed.content).toBeUndefined();
  });

  it("marks likes unsupported with the exact capability copy", async () => {
    const result = await runV2("sort by likes", { sort: "recent" });
    expect(result.mapping.status).toBe("unsupported");
    expect(result.mapping.unmapped).toContainEqual(
      expect.objectContaining({
        reason: "likes_unavailable",
        suggestion:
          "Feeds can’t filter or sort by likes because Pubky does not model likes. Closest options: Popularity (tags/reposts/replies) or Recent.",
      }),
    );
  });

  it("flags followers reach even when the model emits it", async () => {
    const result = await runV2("followers reach", { reach: "followers" });
    expect(result.mapping.status).toBe("unsupported");
    expect(result.mapping.unmapped).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: "followers_not_authorable" })]),
    );
  });

  it("flags unknown content", async () => {
    const result = await runV2("unknown content", { content: "unknown" });
    expect(result.mapping.status).toBe("unsupported");
    expect(result.mapping.unmapped).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: "unknown_content" })]),
    );
  });

  it("uses an App-provided feed id only for update mode", async () => {
    const brain = countingBrain(() => JSON.stringify(v2({ reach: "friends" })));
    const out = await runFeed({
      tenant: testTenant(),
      body: {
        question: "change this to friends",
        proposal_version: 2,
        target_feed_id: "feed_123",
        current_feed: { name: "Bitcoin feed", reach: "all" },
      },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: true, result: { mode: "update", target_feed_id: "feed_123" } });
  });

  it("keeps v1 behavior when proposal version is absent", async () => {
    const brain = countingBrain(() => JSON.stringify(TWO_HOP_BITCOIN_FEED));
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a bitcoin feed" },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: true, result: { version: 1 } });
  });

  it("keeps v1 behavior when the V2 flag is unset", async () => {
    delete process.env.PUBCHI_FEED_PROPOSAL_V2;
    const brain = countingBrain(() => JSON.stringify(TWO_HOP_BITCOIN_FEED));
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a bitcoin feed", proposal_version: 2 },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: true, result: { version: 1 } });
  });

  it("does not let a wire-shaped draft bypass the V2 flag", async () => {
    delete process.env.PUBCHI_FEED_PROPOSAL_V2;
    const brain = countingBrain(() => JSON.stringify(TWO_HOP_BITCOIN_FEED));
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a bitcoin feed", proposal_version: 2, draft: v2() },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: true, result: { version: 1 } });
    expect(brain.calls).toBe(1);
  });

  it("uses the internal draft only while the V2 flag is enabled", async () => {
    const { name, icon, feed } = v2({ reach: "following" });
    const brain = countingBrain(() => JSON.stringify(TWO_HOP_BITCOIN_FEED));
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a bitcoin feed", proposal_version: 2 },
      internalDraft: FeedDraftV2Schema.parse({ name, icon, feed }),
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: true, result: { version: 2 } });
    expect(brain.calls).toBe(0);
  });

  it.each(["error", "timeout"])("reports the estimated feed prompt on a provider %s", async (failure) => {
    vi.useFakeTimers();
    try {
      const { brain } = countingBrain(() => {
        if (failure === "error") throw new Error("provider unavailable");
        return new Promise<string>(() => {});
      });
      const generate = vi.spyOn(brain, "generate");
      const outcome = runFeed({
        tenant: testTenant(),
        body: { question: "bitcoin", proposal_version: 2 },
        now: TEST_NOW,
        brain,
      });
      await vi.advanceTimersByTimeAsync(PHASE0_BUDGETS.per_request_wall_clock_ms);
      const chars = generate.mock.calls[0][0].messages.reduce((n, m) => n + m.content.length, 0);
      const promptTokens = Math.ceil(chars / 4);
      expect(await outcome).toMatchObject({
        ok: false,
        settlementTokens: promptTokens,
        usage: { promptTokens, completionTokens: 0, estimated: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles both v2 attempts after retry failure", async () => {
    const brain = countingBrain(() => "not json");
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a feed", proposal_version: 2 },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: false, code: "FEED_SPECS_INVALID" });
    expect(brain.calls).toBe(2);
    expect(out.settlementTokens).toBeGreaterThan(1);
  });

  it("overwrites model-supplied created_at with server now", async () => {
    const brain = countingBrain(() => JSON.stringify({ ...TWO_HOP_BITCOIN_FEED, created_at: 1_750_000_000 }));
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a two-hop bitcoin feed" },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const parsed = parseFeedProposalV1(out.result);
    expect(parsed).toMatchObject({ ok: true, value: { feed: { created_at: TEST_NOW } } });
    expect(brain.lastMaxOutputTokens).toBe(1200);
    expect(brain.lastProviderOptions).toEqual({ moonshot: { thinking: { type: "disabled" } } });
  });

  it("rejects a question over the per-request input budget before calling the brain", async () => {
    const brain = countingBrain(() => JSON.stringify(TWO_HOP_BITCOIN_FEED));
    const question = "x".repeat(PHASE0_BUDGETS.per_request_input_tokens * 4 + 4);
    expect(estimateInputTokens(question)).toBeGreaterThan(PHASE0_BUDGETS.per_request_input_tokens);
    const out = await runFeed({
      tenant: testTenant(),
      body: { question },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: false, code: "SCHEMA_INVALID", cause: "input_tokens" });
    expect(brain.calls).toBe(0);
  });

  it("keeps the feed prompt byte-identical when owner context is absent", async () => {
    const brain = countingBrain(() => JSON.stringify(TWO_HOP_BITCOIN_FEED));
    const question = "make a two-hop bitcoin feed";
    const out = await runFeed({
      tenant: testTenant(),
      body: { question },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: true });
    expect(brain.lastPrompt).toBe(question);
  });

  it("keeps the pre-v2 system prompt when the feature flag is unset", async () => {
    delete process.env.PUBCHI_FEED_PROPOSAL_V2;
    let systemPrompt = "";
    const brain: Brain = {
      capabilities: {
        name: "v1-prompt",
        providerId: "v1-prompt",
        supportsTools: false,
        supportsImages: false,
        maxContextTokens: 1024,
        samplingDefaults: { temperature: 0 },
      },
      temperature: 0,
      generate: async (args) => {
        systemPrompt = args.messages.find((message) => message.role === "system")?.content ?? "";
        return { text: JSON.stringify(TWO_HOP_BITCOIN_FEED), response: { messages: [] } };
      },
    };
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a bitcoin feed" },
      now: TEST_NOW,
      brain,
    });
    expect(out.ok).toBe(true);
    expect(systemPrompt).toBe(
      [
        "A Pubky feed is a feed of POSTS, never a list of people or profiles.",
        "Convert the request into one JSON object with this shape:",
        '{"feed":{"tags":string[],"domain_tags":string[],"reach":"following"|"friends"|"all"|"wot"|"me","layout":"columns"|"wide"|"visual"|"list","sort":"recent"|"popularity","content":"short"|"long"|"image"|"video"|"link"|"file"|"collection"},"name":string}.',
        "tags and domain_tags are the allowed tag filters; reach, sort, layout, and content must use only the listed enum values.",
        "Do not emit created_at; the server sets it. reach wot means two-hop web of trust.",
        "If asked for people tagged X, express the supported equivalent as posts tagged X and explain that in name.",
        'Example: \'bitcoin posts from my follows\' -> {"feed":{"tags":["bitcoin"],"domain_tags":[],"reach":"following","layout":"columns","sort":"recent","content":"short"},"name":"Bitcoin posts from my follows"}.',
        'Example: \'people tagged bitcoin and synonym\' -> {"feed":{"tags":["bitcoin","synonym"],"domain_tags":[],"reach":"all","layout":"columns","sort":"recent","content":"short"},"name":"Posts tagged bitcoin or synonym"}.',
        'Likes are unsupported: return exactly {"unsupported":"likes"}. Followers reach is unsupported: return exactly {"unsupported":"reach"}.',
        "Return only JSON.",
      ].join(" "),
    );
  });

  it("includes owner context in the proposal prompt", async () => {
    const brain = countingBrain(() => JSON.stringify(TWO_HOP_BITCOIN_FEED));
    const out = await runFeed({
      tenant: testTenant(),
      ownerContext: { about: "Portuguese community", instructions: "Use a calm tone." },
      body: { question: "make a two-hop bitcoin feed" },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: true });
    expect(brain.lastPrompt).toContain("Portuguese community");
    expect(brain.lastPrompt).toContain("Use a calm tone.");
  });

  it("maps people tagged bitcoin and synonym to posts tagged both", async () => {
    let systemPrompt = "";
    let userPrompt = "";
    const brain: Brain = {
      capabilities: {
        name: "mock",
        providerId: "mock",
        supportsTools: false,
        supportsImages: false,
        maxContextTokens: 1024,
        samplingDefaults: { temperature: 1 },
      },
      temperature: 1,
      generate: async (args) => {
        systemPrompt = args.messages.find((message) => message.role === "system")?.content ?? "";
        const content = args.messages.find((message) => message.role === "user")?.content ?? "";
        userPrompt = typeof content === "string" ? content : JSON.stringify(content);
        return {
          text: JSON.stringify({
            feed: {
              tags: ["bitcoin", "synonym"],
              domain_tags: [],
              reach: "all",
              layout: "columns",
              sort: "recent",
              content: "short",
            },
            name: "Posts tagged bitcoin or synonym",
          }),
          response: { messages: [] },
        };
      },
    };
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "Build feed with all the people tagged bitcoin and all the people tagged synonym" },
      now: TEST_NOW,
      brain,
    });
    expect(out).toMatchObject({
      ok: true,
      result: { feed: { feed: { tags: ["bitcoin", "synonym"] }, name: expect.stringMatching(/posts/i) } },
    });
    expect(systemPrompt).toContain("A Pubky feed is a feed of POSTS");
    expect(userPrompt).toContain("all the people tagged bitcoin and all the people tagged synonym");
  });

  it("retries an invalid first response with its validation cause", async () => {
    let calls = 0;
    const telemetry: string[] = [];
    const brain = countingBrain(() => {
      calls += 1;
      return calls === 1 ? '{"feed":{"tags":[]}}' : JSON.stringify(TWO_HOP_BITCOIN_FEED);
    });
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a bitcoin feed" },
      now: TEST_NOW,
      brain: brain.brain,
      telemetry: { increment: (name, labels) => telemetry.push(`${name}:${labels?.cause ?? ""}`) },
    });
    expect(out.ok).toBe(true);
    expect(brain.calls).toBe(2);
    expect(brain.lastPrompt).toContain("Validation error: schema");
    expect(telemetry).toEqual(["feed_retry:"]);
  });

  it("returns FEED_SPECS_INVALID after two invalid responses", async () => {
    const telemetry: string[] = [];
    const brain = countingBrain(() => "not json");
    const out = await runFeed({
      tenant: testTenant(),
      body: { question: "make a bitcoin feed" },
      now: TEST_NOW,
      brain: brain.brain,
      telemetry: { increment: (name, labels) => telemetry.push(`${name}:${labels?.cause ?? ""}`) },
    });
    expect(out).toMatchObject({ ok: false, code: "FEED_SPECS_INVALID", stage: "feed", cause: "json_parse" });
    expect(brain.calls).toBe(2);
    expect(telemetry).toEqual(["feed_retry:", "feed_cause:json_parse"]);
  });

  it("does not exceed the wall-clock budget across retry", async () => {
    const brain = countingBrain(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return "not json";
    });
    const started = performance.now();
    const out = await runFeed({
      tenant: testTenant(),
      deadline: started + 20,
      body: { question: "make a bitcoin feed" },
      now: TEST_NOW,
      brain: brain.brain,
    });
    expect(out).toMatchObject({ ok: false, code: "BRAIN_UNAVAILABLE", cause: "brain_throw" });
    expect(performance.now() - started).toBeLessThan(100);
    expect(brain.calls).toBe(1);
  });
});

describe("standalone feed deadline", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["primary", "fallback"])("aborts the %s model fetch at the Pubchi deadline", async (attempt) => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<BrainFetch>((_input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error("Model fetch did not receive a signal");
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    if (attempt === "fallback") fetchImpl.mockResolvedValueOnce(Response.json({ error: "busy" }, { status: 503 }));
    const model = (name: string) =>
      createOpenAICompatibleBrain({ model: name, apiKey: "test", baseUrl: "http://127.0.0.1:9/v1", fetchImpl });
    const brain = withModelFallback(model("first"), model("second"), { stats: new ModelRouteStats() });
    const response = runFeed({ tenant: testTenant(), body: { question: "bitcoin" }, now: TEST_NOW, brain });
    await vi.advanceTimersByTimeAsync(PHASE0_BUDGETS.per_request_wall_clock_ms - 1);
    const attempts = attempt === "fallback" ? 2 : 1;
    expect(fetchImpl).toHaveBeenCalledTimes(attempts);
    const signal = fetchImpl.mock.calls[attempts - 1][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toMatchObject({ name: "TimeoutError", message: "Pubchi request deadline exceeded" });
    expect(await response).toMatchObject({ ok: false, code: "BRAIN_UNAVAILABLE" });
    expect(fetchImpl).toHaveBeenCalledTimes(attempts);
  });

  it.each(["success", "failure", "timeout"])("clears the deadline timer on %s", async (outcome) => {
    vi.useFakeTimers();
    const { brain } = countingBrain(async () => {
      if (outcome === "failure") throw new Error("provider unavailable");
      if (outcome === "timeout") return new Promise<string>(() => {});
      return JSON.stringify(TWO_HOP_BITCOIN_FEED);
    });
    const generate = vi.spyOn(brain, "generate");
    const response = runFeed({ tenant: testTenant(), body: { question: "bitcoin" }, now: TEST_NOW, brain });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(outcome === "timeout" ? 1 : 0);
    await vi.advanceTimersByTimeAsync(PHASE0_BUDGETS.per_request_wall_clock_ms - 1);
    expect(generate.mock.calls[0][0].abortSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(generate.mock.calls[0][0].abortSignal.aborted).toBe(outcome === "timeout");
    expect((await response).ok).toBe(outcome === "success");
    expect(vi.getTimerCount()).toBe(0);
  });
});
