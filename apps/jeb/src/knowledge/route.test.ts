import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { corpusProductNames, namesFromManifestYaml } from "./corpus-products.js";
import { defaultManifestPath } from "./run-ingest.js";
import { GRAPH_TAG_TOOLS, routeKnowledgeQuestion } from "./route.js";

const VIBES_BOARD = "What vibes are on the vibes board?";
const SUCCESS = [
  "What is Pubky Passport and how does recovery work?",
  "What's new in pubky-app 1.11?",
  "What’s new in pubky-app 1.11?",
  "What's the status of Paykit and Locks?",
  "What can I do on the Pubky Marketplace?",
] as const;

describe("knowledge routing", () => {
  it("routes both vibes board mentions to knowledge and withholds graph tools", () => {
    expect(routeKnowledgeQuestion(VIBES_BOARD)).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
    expect(routeKnowledgeQuestion("What vibes are on the vibes portal?")).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
  });

  it("routes a vibes hostname to knowledge", () => {
    expect(routeKnowledgeQuestion("What vibes are listed at vibes.pubky.app?")).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
    expect(routeKnowledgeQuestion("See https://vibes.pubky.app for the list").requireKnowledge).toBe(true);
  });

  it("keeps the four staging answers on knowledge and off graph tools", () => {
    for (const question of SUCCESS) {
      expect(routeKnowledgeQuestion(question), question).toEqual({
        requireKnowledge: true,
        allowGraphTools: false,
      });
    }
  });

  it("requires knowledge for what-is, what's-new, and status-of even without a product name", () => {
    expect(routeKnowledgeQuestion("What is a widget?").requireKnowledge).toBe(true);
    expect(routeKnowledgeQuestion("What's new today?").requireKnowledge).toBe(true);
    expect(routeKnowledgeQuestion("What's the status of the fridge?").requireKnowledge).toBe(true);
  });

  it.each([
    "Please explain how recovery works",
    "Can you help with this customer support request?",
    "How do encrypted backups work?",
    "Compare encrypted backups with recovery phrases",
    "How is this different from the alternative?",
    "Need help recovering access to my identity",
  ])("routes substantive support and explanation requests to knowledge: %s", (question) => {
    expect(routeKnowledgeQuestion(question, undefined, "answer")).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
  });

  it("keeps graph tools for explicit posts, taggers, and network activity without forcing knowledge", () => {
    expect(routeKnowledgeQuestion("Who tagged posts about Paykit?")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
    expect(routeKnowledgeQuestion("Who tagged posts about the vibes board?")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
    expect(routeKnowledgeQuestion("What's happening with Paykit?")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
    expect(routeKnowledgeQuestion("What is Graph Explorer and who tagged posts about it?")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
  });

  it("grounds a people question about a named product and keeps graph tools", () => {
    const names = ["paykit", "pubky ring"];
    for (const question of [
      "Who built Paykit?",
      "Who maintains Pubky Ring?",
      "Which users can pay with Paykit?",
      "Who built the Paykit everyone is talking about?",
      "Who maintains the Pubky Ring app people keep discussing?",
      "What did the person who is talking about Paykit mean by receipts?",
      "Is the dev who keeps posting about Pubky Ring right that it supports backups?",
    ]) {
      expect(routeKnowledgeQuestion(question, names), question).toEqual({
        requireKnowledge: true,
        allowGraphTools: true,
      });
    }
    // A discussion verb without a people ask is still a product question.
    expect(routeKnowledgeQuestion("What is this Paykit everyone is talking about?", names)).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
  });

  it("keeps the required lookup when a discussion clause asks nothing", () => {
    const names = ["paykit", "pubky ring"];
    for (const question of [
      "I know who is talking about Paykit, but who built it?",
      "Don't tell me who is talking about Paykit, just what it does",
      "Do not show me who is posting about Pubky Ring. Who maintains it?",
    ]) {
      expect(routeKnowledgeQuestion(question, names), question).toMatchObject({ requireKnowledge: true });
    }
  });

  it("leaves an explicit graph ask about a named product off the required lookup", () => {
    const names = ["paykit", "pubky ring"];
    for (const question of [
      "Who tagged posts about Paykit?",
      "Who should I follow for Paykit news?",
      "Who mentioned me about Pubky Ring?",
      "List posts about Pubky Ring and who wrote them",
      "Which people are discussing Paykit?",
      "Who is talking about Paykit?",
      "Who's posting about Paykit?",
      "Which users are posting about Pubky Ring?",
      "@jeb which people are discussing Paykit?",
      "Hey, who is talking about Pubky Ring?",
      "Hey @jeb who is talking about Paykit?",
      "Can you tell me who is talking about Paykit?",
      "Do you know which people are discussing Pubky Ring?",
      "Paykit: who is talking about it?",
      "Ok, so who is posting about Paykit?",
    ]) {
      expect(routeKnowledgeQuestion(question, names), question).toEqual({
        requireKnowledge: false,
        allowGraphTools: true,
      });
      expect(routeKnowledgeQuestion(question, names, "answer"), question).toEqual({
        requireKnowledge: false,
        allowGraphTools: true,
      });
    }
    expect(routeKnowledgeQuestion("Who built Paykit?", names, "find")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
  });

  it("does not force a lookup for a people question that names no product", () => {
    const names = ["paykit", "pubky ring"];
    for (const question of ["Who are you?", "Who made you?", "Which people should I talk to?"]) {
      expect(routeKnowledgeQuestion(question, names, "answer"), question).toEqual({
        requireKnowledge: false,
        allowGraphTools: true,
      });
    }
  });

  it("does not treat a product name's graph word as a network ask", () => {
    expect(routeKnowledgeQuestion("What is Graph Explorer?")).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
    expect(routeKnowledgeQuestion("What is the semantic social graph?")).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
  });

  it("leaves plain graph asks on graph tools without a knowledge requirement", () => {
    expect(routeKnowledgeQuestion("who tagged alice builder")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
    expect(routeKnowledgeQuestion("compare these two posts")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
    expect(routeKnowledgeQuestion("what's happening on the network")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
    expect(routeKnowledgeQuestion("which people are discussing recovery")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
  });

  it.each([
    "What are nexus-service and nexus-watcher?",
    "How does Nexus index homeserver events?",
    "What does Scout return on /v1/query?",
    "How do I query Scout?",
    "How does Pubky App work with Nexus?",
  ])("searches the docs first when a question only names Nexus or Scout: %s", (question) => {
    expect(routeKnowledgeQuestion(question, undefined, "research_pubky")).toEqual({
      requireKnowledge: true,
      allowGraphTools: true,
    });
  });

  it.each([
    "Ask Scout who tagged me",
    "Hi Jeb\nask Scout about pkarr",
    "@jeb use nexus to check my latest activity",
    "Can you query Scout for this account?",
    "Please check Nexus Scout for replies to this post",
    "What is trending on Nexus?",
    "Show my followers from Nexus",
  ])("keeps an explicit Nexus or Scout lookup on the graph: %s", (question) => {
    expect(routeKnowledgeQuestion(question, undefined, "research_pubky")).toEqual({
      requireKnowledge: false,
      allowGraphTools: true,
    });
  });

  it.each([
    ["blank lines", "\n".repeat(60_000)],
    ["at signs", "@".repeat(60_000)],
    ["mentions", "@jeb".repeat(15_000)],
  ])("reads a long post of %s without rescanning it", (_name, filler) => {
    const started = performance.now();
    routeKnowledgeQuestion(`${filler} what is pkarr`, undefined, "research_pubky");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("does not mistake a request to reread the original user post for graph work", () => {
    expect(
      routeKnowledgeQuestion(
        "@Jeb bro no one asked for graph work. please reread the request and the original user post about his keys.",
        undefined,
        "research_pubky",
      ),
    ).toEqual({
      requireKnowledge: true,
      allowGraphTools: false,
    });
  });

  it("does not route greetings, translations, or version numbers", () => {
    expect(routeKnowledgeQuestion("hello jeb")).toEqual({
      requireKnowledge: false,
      allowGraphTools: false,
    });
    expect(routeKnowledgeQuestion("translate this to Portuguese")).toEqual({
      requireKnowledge: false,
      allowGraphTools: false,
    });
    expect(routeKnowledgeQuestion("What about release 1.11?").requireKnowledge).toBe(false);
    expect(routeKnowledgeQuestion("See e.g. the note").requireKnowledge).toBe(false);
  });

  it("covers manifest products and knowledge-base titles", () => {
    const yaml = readFileSync(defaultManifestPath(), "utf8");
    const fromManifest = namesFromManifestYaml(yaml);
    expect(fromManifest).toContain("bitkit");
    expect(fromManifest).toContain("pkarr");
    expect(fromManifest).toContain("pubky-app");
    const names = corpusProductNames();
    expect(names).toContain("bitkit");
    expect(names).toContain("vibes");
    expect(names).toContain("pubky passport");
    expect(routeKnowledgeQuestion("How does Bitkit work?", names).requireKnowledge).toBe(true);
    expect(routeKnowledgeQuestion("How does pkarr resolve names?", names).requireKnowledge).toBe(true);
    expect(routeKnowledgeQuestion("How does the weather work?", names).requireKnowledge).toBe(false);
    expect(routeKnowledgeQuestion("How does the weather work?", names, "answer").requireKnowledge).toBe(true);
  });

  it("lists the graph and tag catalog separately from search_knowledge", () => {
    expect(GRAPH_TAG_TOOLS).toContain("get_topic_brief");
    expect(GRAPH_TAG_TOOLS).toContain("get_tag_landscape");
    expect(GRAPH_TAG_TOOLS).toContain("search_posts_by_tag");
    expect(GRAPH_TAG_TOOLS).toContain("get_post");
    expect(GRAPH_TAG_TOOLS).not.toContain("search_knowledge");
    expect(GRAPH_TAG_TOOLS).not.toContain("search_web");
  });
});
