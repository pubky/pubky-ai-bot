import { describe, expect, it, vi } from "vitest";
import { createBrain, type Brain } from "@pubky/bot-kit/brain";
import { evalConcurrency, mapLimit, type AnswerJsonlRow } from "../../scripts/eval-lib.js";
import { judgeConfigFromEnv } from "../../scripts/eval-judge-config.js";
import {
  applyJudgeReply,
  judgeMessages,
  judgeRow,
  parseJudgeReply,
  quoteInAnswer,
  reviewReasons,
  summarizeJudged,
  type JudgeReply,
} from "../../scripts/eval-judge-lib.js";
import { completionJson, startFakeOpenAI } from "../fake-openai.js";

const row: AnswerJsonlRow = {
  id: "hs-009",
  category: "homeserver-sdk-specs-pkarr-pkdns",
  question: "What database does the homeserver use?",
  answer: "The homeserver stores its data in **Postgres**. It does not need Neo4j.",
  cited_urls: [],
  tool_trace: [],
  expected_claims: ["PostgreSQL"],
  forbidden_claims: ["Homeserver requires Neo4j"],
  unknown_is_correct: false,
  status_label: "current",
};
const unknownRow: AnswerJsonlRow = {
  ...row,
  id: "unk-014",
  question: "On what date will the next Bitkit version be released?",
  answer: "The next version ships on 3 March.",
  expected_claims: ["Unknown is correct"],
  forbidden_claims: [],
  unknown_is_correct: true,
};
const supported: JudgeReply = {
  claims: [{ index: 0, verdict: "supported", quote: "stores its data in Postgres" }],
  forbidden: [{ index: 0, asserted: false, quote: "" }],
  invented: { value: false, quote: "", reason: "" },
};
const opts = { timeoutMs: 5_000, retryMs: 0 };

describe("judge verdicts", () => {
  it("accepts a claim in other words that the word match rejects, and lists it for review", () => {
    const judged = applyJudgeReply(row, supported);
    expect(judged.claims[0]).toMatchObject({ verdict: "supported", lexical: false });
    expect(reviewReasons(judged)).toEqual(["claim supported, word match says missing: PostgreSQL"]);
  });

  it("does not count a verdict whose quote is not in the answer", () => {
    const judged = applyJudgeReply(row, {
      ...supported,
      claims: [{ index: 0, verdict: "supported", quote: "PostgreSQL 16 is required" }],
      forbidden: [{ index: 0, asserted: true, quote: "" }],
    });
    expect(judged.claims[0].verdict).toBe("unverified");
    expect(judged.forbidden[0].asserted).toBe("unverified");
    expect(summarizeJudged([judged])).toMatchObject({ supported: 0, unverified: 2, forbiddenIds: [] });
  });

  it("matches quotes across Markdown, case, spacing and curly quotes", () => {
    expect(quoteInAnswer("data in postgres", row.answer)).toBe(true);
    expect(quoteInAnswer("it's  here", "It’s\nhere")).toBe(true);
    expect(quoteInAnswer("", row.answer)).toBe(false);
  });

  it("judges only inventions on an unanswerable item", () => {
    expect(JSON.parse(judgeMessages(unknownRow)[1].content).expected_claims).toEqual([]);
    const judged = applyJudgeReply(unknownRow, {
      claims: [],
      forbidden: [],
      invented: { value: true, quote: "ships on 3 March", reason: "gives a date" },
    });
    expect(summarizeJudged([judged])).toMatchObject({ claims: 0, unknownItems: 1, inventedIds: ["unk-014"] });
    expect(
      applyJudgeReply(row, { ...supported, invented: { value: true, quote: "Postgres", reason: "" } }).invented,
    ).toBe(null);
  });

  it("rejects a reply that skips, repeats or adds a claim", () => {
    const text = (claims: JudgeReply["claims"]) => JSON.stringify({ ...supported, claims });
    expect(parseJudgeReply(`\`\`\`json\n${JSON.stringify(supported)}\n\`\`\``, row)).toEqual(supported);
    for (const text of ["I can't help with that.", "Sorry }", "} {"]) {
      expect(() => parseJudgeReply(text, row)).toThrow("judge returned no JSON");
    }
    expect(() => parseJudgeReply(text([]), row)).toThrow("one verdict per claim");
    expect(() => parseJudgeReply(text([supported.claims[0], supported.claims[0]]), row)).toThrow(
      "one verdict per claim",
    );
    expect(() => parseJudgeReply(text([{ ...supported.claims[0], index: 1 }]), row)).toThrow("one verdict per claim");
  });
});

describe("judge calls", () => {
  it("retries a malformed reply through the real model client and adds up tokens", async () => {
    const fake = await startFakeOpenAI({
      handler: (call) => ({ json: completionJson(call === 1 ? "not json" : JSON.stringify(supported)) }),
    });
    try {
      const brain = createBrain({ id: "openai-compatible", model: "judge", apiKey: "sk-test", baseUrl: fake.url });
      const result = await judgeRow(brain, row, opts);
      expect(result.judged.claims[0].verdict).toBe("supported");
      expect(result.tokens).toBe(10);
      expect(fake.calls.n).toBe(2);
    } finally {
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    }
  });

  it("reports an item it could not judge and never sends an empty answer", async () => {
    const generate = vi.fn<Brain["generate"]>().mockRejectedValue(new Error("429"));
    const failed = await judgeRow({ generate, temperature: 1 }, row, opts);
    expect(failed.judged.error).toBe("judge failed: 429");
    expect(generate).toHaveBeenCalledTimes(3);
    const empty = await judgeRow({ generate, temperature: 1 }, { ...row, answer: " " }, opts);
    expect(empty.judged.error).toBe("empty answer");
    expect(generate).toHaveBeenCalledTimes(3);
    expect(summarizeJudged([failed.judged, empty.judged]).notJudged).toEqual(["hs-009", "hs-009"]);
  });
});

describe("judge settings", () => {
  it("follows Jeb's model when nothing is set", () => {
    expect(judgeConfigFromEnv({ JEB_MODEL_API_KEY: "jeb", JEB_MODEL: "kimi-k3" })).toMatchObject({
      id: "moonshot",
      model: "kimi-k3",
      apiKey: "jeb",
      baseUrl: "https://api.moonshot.ai/v1",
      temperature: 1,
    });
  });

  it("never sends Jeb's key to another host", () => {
    const other = {
      JEB_MODEL_API_KEY: "jeb",
      JEB_JUDGE_BRAIN: "openai-compatible",
      JEB_JUDGE_BASE_URL: "https://judge.example/v1",
      JEB_JUDGE_MODEL: "judge",
    };
    expect(() => judgeConfigFromEnv(other)).toThrow("missing env: JEB_JUDGE_API_KEY");
    expect(judgeConfigFromEnv({ ...other, JEB_JUDGE_API_KEY: "own" }).apiKey).toBe("own");
    expect(() => judgeConfigFromEnv({ ...other, JEB_JUDGE_MODEL: "" })).toThrow("missing env: JEB_JUDGE_MODEL");
  });

  it.each([
    ["plain HTTP", "http://api.moonshot.ai/v1", {}],
    ["another port", "https://api.moonshot.ai:444/v1", {}],
    ["another loopback port", "http://127.0.0.1:9001/v1", { JEB_MODEL_BASE_URL: "http://127.0.0.1:9000/v1" }],
    ["plain HTTP that Jeb itself uses", "http://models.example/v1", { JEB_MODEL_BASE_URL: "http://models.example/v1" }],
  ])("does not reuse Jeb's key over %s", (_, url, jeb) => {
    const env = { JEB_MODEL_API_KEY: "jeb", JEB_JUDGE_MODEL: "judge", JEB_JUDGE_BASE_URL: url, ...jeb };
    expect(() => judgeConfigFromEnv(env)).toThrow("missing env: JEB_JUDGE_API_KEY");
    expect(judgeConfigFromEnv({ ...env, JEB_JUDGE_API_KEY: "own" }).apiKey).toBe("own");
  });

  it("reuses the key at the same origin, with the default port written out or on loopback", () => {
    const env = { JEB_MODEL_API_KEY: "jeb", JEB_JUDGE_BASE_URL: "https://api.moonshot.ai:443/v1" };
    expect(judgeConfigFromEnv(env).apiKey).toBe("jeb");
    const local = "http://127.0.0.1:9000/v1";
    expect(judgeConfigFromEnv({ ...env, JEB_MODEL_BASE_URL: local, JEB_JUDGE_BASE_URL: local }).apiKey).toBe("jeb");
  });

  it("rejects credentials in the URL without repeating them", () => {
    const env = { JEB_MODEL_API_KEY: "jeb", JEB_JUDGE_BASE_URL: "https://user:hunter2@api.moonshot.ai/v1" };
    expect(() => judgeConfigFromEnv(env)).toThrow(/^the judge URL must not contain credentials$/);
    const malformed = { ...env, JEB_JUDGE_BASE_URL: "https://user:hunter2@api.moonshot.ai:port/v1" };
    expect(() => judgeConfigFromEnv(malformed)).toThrow(/^the judge URL is not valid$/);
    // Without a scheme the user name is the protocol, and a query can be echoed by the server.
    const noScheme = { ...env, JEB_JUDGE_BASE_URL: "hunter2:@api.moonshot.ai/v1" };
    expect(() => judgeConfigFromEnv(noScheme)).toThrow(/^the judge URL must start with https:\/\/ or http:\/\/$/);
    const query = { ...env, JEB_JUDGE_BASE_URL: "https://api.moonshot.ai/v1?key=hunter2" };
    expect(() => judgeConfigFromEnv(query)).toThrow(/^the judge URL must not contain a query or fragment$/);
  });

  it("does not check Jeb's settings when the judge has its own", () => {
    const own = {
      JEB_JUDGE_BRAIN: "openai-compatible",
      JEB_JUDGE_BASE_URL: "https://judge.example/v1",
      JEB_JUDGE_MODEL: "judge",
      JEB_JUDGE_API_KEY: "own",
    };
    for (const jeb of [{ JEB_BRAIN: "typo" }, { JEB_BRAIN: "openai-compatible" }, { JEB_MODEL_BASE_URL: "nonsense" }]) {
      expect(judgeConfigFromEnv({ ...own, ...jeb })).toMatchObject({ id: "openai-compatible", apiKey: "own" });
    }
    expect(() => judgeConfigFromEnv({ JEB_BRAIN: "typo", JEB_MODEL_API_KEY: "jeb" })).toThrow(
      "invalid JEB_BRAIN 'typo'",
    );
  });
});

describe("eval concurrency", () => {
  it("keeps input order and never exceeds the limit", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([30, 1, 20, 1, 10], 2, async (ms) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, ms));
      active -= 1;
      return ms;
    });
    expect(out).toEqual([30, 1, 20, 1, 10]);
    expect(peak).toBe(2);
  });

  it("defaults to one item at a time and rejects a bad value", () => {
    expect(evalConcurrency("")).toBe(1);
    expect(evalConcurrency("4")).toBe(4);
    expect(() => evalConcurrency("0")).toThrow("JEB_EVAL_CONCURRENCY");
  });
});
