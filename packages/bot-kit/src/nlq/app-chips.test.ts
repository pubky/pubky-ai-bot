import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { loadGoldenScoutGraph } from "../scout/schema-model.js";
import { resetScoutSchemaCacheForTests, setActiveScoutSchemaForTests } from "../scout/schema-cache.js";
import { classifyIntent, WHAT_DID_I_MISS, type IntentRegexTables } from "./intent.js";
import { INTENT_REGEX_TABLES } from "../../../../apps/jeb/src/intent.js";
import { extractPostUri, planNlq } from "./planner.js";

const OWNER = "fgp3fnesafwnp3eb9hq6xfb8p3i8cqnh5awyjsoe6uqas3pautzy";
const TABLES: IntentRegexTables = {
  decline: /$a/,
  declineMnemonicAsk: /$a/,
  summarize: /$a/,
  whatDidIMiss: WHAT_DID_I_MISS,
  summarizeThread: /$a/,
  explain: /$a/,
  researchPubky: /$a/,
  researchPubkyPhrase: /$a/,
  researchWeb: /$a/,
  currentEvents: /$a/,
  evidence: /$a/,
  find: /$a/,
  compare: /$a/,
  translate: /$a/,
};

const CHIP_ROUTES = [
  ["What did I miss?", "get_what_did_i_miss"],
  ["hi, what did I miss?", "get_what_did_i_miss"],
  ["Hey Pubchi, what did I miss?", "get_what_did_i_miss"],
  ["can you tell me what did I miss?", "get_what_did_i_miss"],
  ["Who tagged me?", "get_user_tags"],
  ["hi, who tagged me?", "get_user_tags"],
  ["Hey Pubchi, who tagged me?", "get_user_tags"],
  ["can you tell me who tagged me?", "get_user_tags"],
  ["Who are the most followed users on Pubky?", "rank_users"],
  ["Who has the most tags?", "rank_users"],
  ["Who are the top taggers?", "rank_users"],
  ["Who are the most active people I follow?", "rank_users"],
  ["What are the most active threads right now?", "top_posts"],
  ["What tags are trending this week?", "get_emerging_topics"],
  ["Who should I follow?", "recommend_follows"],
  ["Which accounts I follow have gone quiet?", "stale_follows"],
] as const;

describe("Pubchi App chip routing", () => {
  beforeEach(() => setActiveScoutSchemaForTests(loadGoldenScoutGraph(), "live"));
  afterEach(() => resetScoutSchemaCacheForTests());

  it.each(CHIP_ROUTES)("routes %s to %s", async (question, tool) => {
    const result = await planNlq(
      { question, asker: OWNER, pubchiMode: true, now_ms: 1_757_500_000_000 },
      { tables: TABLES, client: { schema: async () => loadGoldenScoutGraph() }, rawEnabled: false },
    );
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    if (result.ok) expect(result.planned[0]?.tool).toBe(tool);
  });

  it("routes the same App permalink to the post namespace of each caller", async () => {
    const id = "0035NV17R994G";
    const question = `summarize this thread https://pubky.app/post/${OWNER}/${id}`;
    for (const [pubchiMode, namespace] of [
      [true, "social/v1"],
      [false, "pubky.app"],
    ] as const) {
      const result = await planNlq(
        { question, pubchiMode },
        { tables: INTENT_REGEX_TABLES, client: { schema: async () => loadGoldenScoutGraph() }, rawEnabled: false },
      );
      expect(result).toMatchObject({
        ok: true,
        planned: [{ tool: "scout_get_thread", args: { uri: `pubky://${OWNER}/pub/${namespace}/posts/${id}` } }],
      });
    }
  });

  it("keeps a direct Social v1 post address when Jeb plans a thread summary", async () => {
    const uri = `pubky://${OWNER}/pub/social/v1/posts/0035NV17R994G`;
    const result = await planNlq(
      { question: `summarize ${uri}?`, pubchiMode: false },
      { tables: INTENT_REGEX_TABLES, client: { schema: async () => loadGoldenScoutGraph() }, rawEnabled: false },
    );
    expect(result).toMatchObject({ ok: true, planned: [{ tool: "scout_get_thread", args: { uri } }] });
    expect(extractPostUri(`summarize ${uri}/0035NV17R994G.json`, false)).toBeUndefined();
    expect(extractPostUri(`summarize ${uri.replace("social/v1", "pubky.app")}`, true)).toBeUndefined();
  });

  it("keeps an explicit mixed-case Social v1 namespace for both bots", () => {
    const uri = `pubky://${OWNER}/pub/social/v1/posts/0035NV17R994G`;
    const question = `summarize ${uri.replace("social/v1", "SoCiAl/V1")}`;
    expect(extractPostUri(question, false)).toBe(uri);
    expect(extractPostUri(question, true)).toBe(uri);
  });

  it("never converts an uppercase legacy namespace into a Pubchi v1 target", () => {
    const uri = `pubky://${OWNER}/pub/pubky.app/posts/0035NV17R994G`;
    const question = `summarize ${uri.replace("pubky.app", "PUBKY.APP")}`;
    expect(extractPostUri(question, false)).toBe(uri);
    expect(extractPostUri(question, true)).toBeUndefined();
  });

  it.each(["", "?", "/", "/?", ".", "#reply", "?utm=1"])(
    "summarizes a post address followed by %j in each caller's namespace",
    async (tail) => {
      const id = "0035NV17R994G";
      for (const [pubchiMode, namespace] of [
        [true, "social/v1"],
        [false, "pubky.app"],
      ] as const) {
        const uri = `pubky://${OWNER}/pub/${namespace}/posts/${id}`;
        const question = `can you summarize ${uri}${tail}`;
        expect(extractPostUri(question, pubchiMode), question).toBe(uri);
        expect(
          classifyIntent({ text: question, authorIsBot: false, isSelf: false }, INTENT_REGEX_TABLES),
          question,
        ).toBe("summarize_thread");
        const result = await planNlq(
          { question, pubchiMode },
          { tables: INTENT_REGEX_TABLES, client: { schema: async () => loadGoldenScoutGraph() }, rawEnabled: false },
        );
        expect(result, question).toMatchObject({ ok: true, planned: [{ tool: "scout_get_thread", args: { uri } }] });
      }
    },
  );

  it.each(["/0035NV17R994G.json", "/0035NV17R994G-title.json", "A", ".json", "-draft", "_x"])(
    "does not read a post address continued by %j as that post",
    (tail) => {
      for (const [pubchiMode, namespace] of [
        [true, "social/v1"],
        [false, "pubky.app"],
      ] as const) {
        const question = `summarize pubky://${OWNER}/pub/${namespace}/posts/0035NV17R994G${tail}`;
        expect(extractPostUri(question, pubchiMode), question).toBeUndefined();
      }
    },
  );

  it("keeps graph questions and catalog questions out of deterministic feed routing", async () => {
    const graph = await planNlq(
      { question: "What are people posting about bitcoin?", asker: OWNER, pubchiMode: true, now_ms: 1_757_500_000_000 },
      { tables: TABLES, client: { schema: async () => loadGoldenScoutGraph() }, rawEnabled: false },
    );
    expect(graph).toMatchObject({ ok: true });
    if (graph.ok) expect(graph.planned[0]?.tool).toBe("get_topic_brief");

    const jeb = await planNlq(
      { question: "explain pubky using nexus scout", now_ms: 1_757_500_000_000 },
      { tables: INTENT_REGEX_TABLES, client: { schema: async () => loadGoldenScoutGraph() }, rawEnabled: false },
    );
    expect(jeb).toMatchObject({ ok: true });
    if (jeb.ok) expect(jeb.planned[0]?.tool).toBe("get_emerging_topics");
  });

  it.each(["who tagged bitcoin", "please tell me who tagged bitcoin", "what did I miss in the bitcoin price"])(
    "does not turn semantic content into an owner chip: %s",
    async (question) => {
      const result = await planNlq(
        { question, asker: OWNER, pubchiMode: true, now_ms: 1_757_500_000_000 },
        { tables: TABLES, client: { schema: async () => loadGoldenScoutGraph() }, rawEnabled: false },
      );
      expect(result.ok ? result.planned[0]?.tool : undefined).not.toBe("get_user_tags");
    },
  );
});
