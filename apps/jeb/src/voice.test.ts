import { describe, expect, it } from "vitest";
import { capCitationLinks, findCitationLinks } from "./citation-links.js";
import { forbiddenHits, lintVoice, SHORT_REPLY_CITATION_CAP, SOURCES_MODE_CITATION_CAP } from "./voice.js";

function rules(result: ReturnType<typeof lintVoice>): string[] {
  return result.violations.map((v) => v.rule);
}

describe("voice linter: forbidden openers", () => {
  it("strips 'Great question!' and capitalizes the real answer", () => {
    const r = lintVoice("Great question! the answer is pkarr.");
    expect(r.text).toBe("The answer is pkarr.");
    expect(rules(r)).toContain("forbidden_opener");
  });

  it("strips stacked openers and greeting", () => {
    const r = lintVoice("Hello! Sure, I'd be happy to help. PKARR is a DNS-like layer.");
    expect(r.text).toBe("PKARR is a DNS-like layer.");
    expect(rules(r).filter((x) => x === "forbidden_opener").length).toBeGreaterThanOrEqual(2);
  });

  it("leaves a clean opening untouched", () => {
    const r = lintVoice("PKARR publishes public keys as DNS packets.");
    expect(r.text).toBe("PKARR publishes public keys as DNS packets.");
    expect(r.violations).toHaveLength(0);
  });
});

describe("voice linter: AI disclaimers and throat clearing", () => {
  it("removes 'As an AI' sentences", () => {
    const r = lintVoice("As an AI language model, I have limits. Homeservers store user data.");
    expect(r.text).toBe("Homeservers store user data.");
    expect(rules(r)).toContain("ai_disclaimer");
  });

  it("keeps an answer that describes something as an AI product", () => {
    const answer =
      "The knowledge base describes Jeb as an AI-powered bot that writes summaries ([Glossary](https://github.com/pubky/kb/blob/main/Glossary.md)).\n\nIt reads public data.";
    expect(lintVoice(answer)).toMatchObject({ text: answer });
    expect(lintVoice("As an AI-powered bot, Jeb reads public posts.").text).toBe(
      "As an AI-powered bot, Jeb reads public posts.",
    );
  });

  it("strips a phrase up to the end of its sentence, not to a dot inside a URL or version", () => {
    expect(
      lintVoice("As an AI model, I read https://pubky.org/faq.md for v0.10 only. Homeservers store data.").text,
    ).toBe("Homeservers store data.");
    expect(lintVoice("Homeservers store data. Let me know if you need any help with pubky.app or v1.2.").text).toBe(
      "Homeservers store data.",
    );
  });

  it("removes a disclaimer that starts a later sentence or line", () => {
    expect(lintVoice("PKARR uses the DHT. As an AI, I cannot test it. Records expire.").text).toBe(
      "PKARR uses the DHT. Records expire.",
    );
    expect(lintVoice("PKARR uses the DHT.\nAs an AI, I cannot test it.").text).toBe("PKARR uses the DHT.");
  });

  it.each([
    ["bold sentence", "**As an AI language model, I cannot test it.** PKARR works.", "PKARR works."],
    ["bold opening", "**As an AI**, I cannot test it. PKARR works.", "PKARR works."],
    ["heading", "# As an AI, I cannot test it.\nPKARR works.", "PKARR works."],
    ["bullet", "- As an AI, I cannot test it.\n- PKARR works.", "- PKARR works."],
    ["bullet with more text", "- As an AI, I cannot test it. PKARR works.", "- PKARR works."],
    ["numbered item", "1. As an AI, I cannot test it.\n2. PKARR works.", "2. PKARR works."],
    ["quote", "> As an AI, I cannot test it.\n> PKARR works.", "> PKARR works."],
    ["hyphenated, first person", "As an AI-powered assistant, I cannot test it. PKARR works.", "PKARR works."],
  ])("removes a disclaimer in a %s and leaves no empty mark", (_, text, kept) => {
    const r = lintVoice(text);
    expect(r.text).toBe(kept);
    expect(rules(r)).toContain("ai_disclaimer");
  });

  it("stays fast on long runs of list marks and spaces", () => {
    const started = performance.now();
    for (const run of ["* ", " ", "\n", "*", "as an ai-"]) lintVoice(`${run.repeat(100_000)}as an ai`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("removes hedging spam and sign-offs", () => {
    const r = lintVoice(
      "It's important to note that tags are claims. In conclusion, claimants matter. I hope this helps!",
    );
    expect(r.text).toBe("Tags are claims. Claimants matter.");
    expect(rules(r)).toContain("throat_clearing");
  });
});

describe("voice linter: exclamations", () => {
  it("collapses runs of exclamation marks", () => {
    const r = lintVoice("This is huge!!! Really.");
    expect(r.text).toBe("This is huge! Really.");
    expect(rules(r)).toContain("exclamation_run");
  });

  it("caps total exclamation density", () => {
    const r = lintVoice("One! Two! Three! Four!");
    expect(r.text).toBe("One! Two! Three. Four.");
    expect(rules(r)).toContain("exclamation_density");
  });
});

describe("voice linter: emoji", () => {
  it("removes emoji including ZWJ sequences", () => {
    const r = lintVoice("Nice work 🚀 on the release 👍🏽.");
    expect(r.text).toBe("Nice work on the release.");
    expect(rules(r)).toContain("emoji");
  });
});

describe("voice linter: citation cap", () => {
  const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://example.com/doc${i}`).join(" ");

  it("keeps at most the cap in a short reply", () => {
    const r = lintVoice(`See ${urls(5)}`);
    expect((r.text.match(/https:\/\/example\.com/g) ?? []).length).toBe(SHORT_REPLY_CITATION_CAP);
    expect(rules(r)).toContain("citation_cap");
  });

  it("keeps the text of a Markdown link over the cap and leaves no empty link", () => {
    const link = (n: number) => `[source ${n}](https://example.com/doc${n})`;
    const r = lintVoice(`See ${link(1)}, ${link(2)}, ${link(3)}, ${link(4)} and https://example.com/doc5 too.`);
    expect(r.text).toBe(`See ${link(1)}, ${link(2)}, ${link(3)}, source 4 and example.com too.`);
    expect(r.violations.filter((v) => v.rule === "citation_cap")).toHaveLength(2);
  });

  it("does not count code or placeholder addresses, so the real source stays", () => {
    const text =
      "Your site is https://<your-key>/ and https://blog.<your-key>/.\n```\ncurl https://example.com/a\n```\nUse `https://example.com/b`, https://example.com/1 and https://example.com/2.\nGuide: https://example.com/3";
    expect(lintVoice(text)).toMatchObject({ text, violations: [] });
  });

  it("drops a URL that stands alone on its line, and names the host inside a sentence", () => {
    const r = lintVoice(`See ${urls(3)}\n- https://example.com/doc3\nOpen https://explorer.example.org/x, then check.`);
    expect(r.text).toBe(`See ${urls(3)}\nOpen explorer.example.org, then check.`);
  });

  it("counts a link whose text is its own URL once", () => {
    const link = (n: number) => `[https://example.com/doc${n}](https://example.com/doc${n})`;
    expect(lintVoice(`See ${link(1)} ${link(2)} ${link(3)}`).violations).toHaveLength(0);
  });

  const three = `See ${urls(3)}.`;
  const key = "8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty";

  it.each([
    // Text with brackets, tags or its own URL.
    ["[Vec<T>](https://a.co/4) holds it", "Vec<T> holds it"],
    ["[a < b](https://a.co/4) here", "a < b here"],
    ["[arrays [0]](https://a.co/4) here", "arrays [0] here"],
    ["[https://a.co/4](https://a.co/4) here", "a.co here"],
    ["[![logo](https://a.co/l.png)](https://a.co/4) here", "logo here"],
    // Titles, angle brackets and parentheses.
    ["[Foo](https://a.co/4 'title') here", "Foo here"],
    ["[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) here", "Foo here"],
    ["Read <https://a.co/4> first", "Read a.co first"],
    ["Read https://a.co/4<br>first", "Read a.co<br>first"],
    ["(see https://en.wikipedia.org/wiki/Foo_(bar))", "(see en.wikipedia.org)"],
    // Punctuation and words around the URL stay. A host with www would be a link again.
    ['It says "https://a.co/4", twice', 'It says "a.co", twice'],
    ["Use **https://www.npmjs.com/package/x**.", "Use npmjs.com."],
    ["Open https://docs.example.", "Open docs.example."],
    ["Open www.npmjs.com/package/x now", "Open npmjs.com now"],
    ["请看https://a.co/doc4，然后打开应用。", "请看a.co，然后打开应用。"],
    [`Written by pubky://${key}/pub/x in March`, "Written by 8um71us3… in March"],
    // Tables, tags, emphasis and local addresses.
    [
      "| Docs | Guide |\n|---|---|\n|https://a.co/4|Official docs|",
      "| Docs | Guide |\n|---|---|\n|a.co|Official docs|",
    ],
    ["Open http://localhost:15411 there", "Open localhost:15411 there"],
    ["Try https://bücher.example/x too", "Try bücher.example too"],
    ["Docs:\n- **https://a.co/4**\nDone", "Docs:\nDone"],
    // A footnote, or a label with more than an address, is text.
    ["[^4]: https://a.co/4 explains it.", "[^4]: a.co explains it."],
    ["[4]: https://a.co/4 - Homeserver guide", "[4]: a.co - Homeserver guide"],
    // A definition goes, and so do the marks that pointed to it, but not the same marks in code.
    ["See [d][4] and `rows[0][4]`.\n\n[4]: https://a.co/4", "See d and `rows[0][4]`."],
    ["As [the docs][1] say.\n\n[1]: https://a.co/4", "As the docs say."],
  ])("leaves readable text and no link over the cap: %s", (input, expected) => {
    const r = lintVoice(`${three}\n\n${input}`);
    expect(r.text).toBe(`${three}\n\n${expected}`);
    expect(findCitationLinks(r.text)).toHaveLength(3);
  });

  it("drops the rest of a list of URLs without repeating their host or its separators", () => {
    for (const separator of [" ", ", ", "; ", " | "]) {
      const list = (n: number) => `Sources: ${urls(n).replaceAll(" ", separator)}`;
      expect(lintVoice(list(12), { citationCap: SOURCES_MODE_CITATION_CAP }).text).toBe(list(8));
      const alone = (n: number) => urls(n).replaceAll(" ", separator);
      expect(lintVoice(alone(5)).text).toBe(alone(3));
    }
  });

  it("counts every address of a line that starts like a definition", () => {
    const text = `[1]: https://a.co/1 and ${urls(4)}`;
    expect(findCitationLinks(lintVoice(text).text)).toHaveLength(3);
  });

  it("ends an open code block with the quote or list item it is in", () => {
    for (const open of ["> ```\n> npm i\n\n", "- ```\n  npm i\n\n"]) {
      expect(findCitationLinks(lintVoice(`${open}Docs: ${urls(5)}`).text), open).toHaveLength(3);
    }
  });

  it("leaves an address in an HTML attribute and the words around it alone", () => {
    const text = `${three} <a href="https://a.co/4">the guide</a> explains it.`;
    expect(lintVoice(text)).toMatchObject({ text, violations: [] });
  });

  it("does not take code for links, also when a fence is not closed", () => {
    for (const code of [
      "``a ` https://a.co/4``",
      "```sh\ncurl https://a.co/4\n```",
      "```\nhttps://a.co/4 https://a.co/5",
    ]) {
      expect(lintVoice(`${three}\n\n${code}`).violations, code).toEqual([]);
    }
    // A single backtick in one list item does not hide the links of the next.
    expect(rules(lintVoice(`- a \` b\n- ${urls(4)} \``))).toContain("citation_cap");
  });

  it("reads long and unclosed input in one pass", () => {
    const hostile = [
      `${urls(4)}${".".repeat(50_000)}x`,
      "[a](".repeat(5_000),
      "[".repeat(50_000),
      `https://a.co/(${")".repeat(50_000)}`,
      "`a``b```c".repeat(5_000),
    ];
    const started = performance.now();
    for (const text of hostile) capCitationLinks(text, 3, /^- /);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("allows more citations in sources mode cap", () => {
    const r = lintVoice(`See ${urls(6)}`, { citationCap: SOURCES_MODE_CITATION_CAP });
    expect((r.text.match(/https:\/\/example\.com/g) ?? []).length).toBe(6);
    expect(r.violations).toHaveLength(0);
  });

  it("counts pubky URIs toward the cap", () => {
    const id = "a".repeat(52);
    const text = [1, 2, 3, 4].map((i) => `pubky://${id}/pub/pubky.app/posts/000000000000${i}`).join(" ");
    const r = lintVoice(text);
    expect((r.text.match(/pubky:\/\//g) ?? []).length).toBe(SHORT_REPLY_CITATION_CAP);
    expect(rules(r)).toContain("citation_cap");
  });
});

describe("voice linter: preservation", () => {
  it("does not mutilate a normal technical answer", () => {
    const good =
      "Homeservers are always-on web servers that hold user data under the user's key. Signup on the public homeserver needs an invite token; see https://pubky.org and the repo docs.";
    const r = lintVoice(good);
    expect(r.text).toBe(good);
    expect(r.violations).toHaveLength(0);
  });

  it("keeps a leading pubky URI lowercase", () => {
    const text = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/0000000000001 is the source.`;
    const r = lintVoice(`Great question! ${text}`);
    expect(r.text.startsWith("pubky://")).toBe(true);
  });
});

describe("voice linter: markdown emphasis", () => {
  it("strips bold and underscore emphasis, keeps list dashes", () => {
    const r = lintVoice("Use **pkarr** and __homeservers__.\n- first\n- second");
    expect(r.text).toBe("Use pkarr and homeservers.\n- first\n- second");
    expect(rules(r)).toContain("markdown_emphasis");
  });

  it("strips leading markdown headers", () => {
    const r = lintVoice("# Title\n## Sub\nThe body.");
    expect(r.text).toBe("Title\nSub\nThe body.");
    expect(rules(r)).toContain("markdown_emphasis");
  });

  it("leaves headings and bold intact when allowMarkdown is set", () => {
    const text = "## Title\nUse **pkarr** here.";
    const r = lintVoice(text, { allowMarkdown: true });
    expect(r.text).toBe(text);
    expect(rules(r)).not.toContain("markdown_emphasis");
  });

  it("renders the exact ETF approximations without accidental strikethrough", () => {
    const r = lintVoice("The fund bought ~642 BTC (~$50.6M) in the latest session.");
    expect(r.text).toBe("The fund bought about 642 BTC (about $50.6M) in the latest session.");
    expect(rules(r)).toContain("render_safety");
    expect(r.text).not.toContain("~");
  });

  it("escapes non-numeric tilde pairs that remark-gfm would render as deletion", () => {
    const r = lintVoice("Keep ~this literal~ rather than striking it.");
    expect(r.text).toBe("Keep \\~this literal\\~ rather than striking it.");
    expect(rules(r).filter((rule) => rule === "render_safety")).toHaveLength(2);
  });

  it("preserves tildes in web and Pubky URIs", () => {
    const text =
      "See https://example.com/~alice?q=~recent and pubky://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/pub/~archive.";
    const r = lintVoice(text);
    expect(r.text).toBe(text);
    expect(rules(r)).not.toContain("render_safety");
  });

  it("preserves tildes in inline and fenced code", () => {
    const text = 'Use `npm install pkg@~1.2.3`.\n```\nconst range = "~2.0";\n```';
    const r = lintVoice(text);
    expect(r.text).toBe(text);
    expect(rules(r)).not.toContain("render_safety");
  });

  it("preserves deliberate strikethrough and an already escaped tilde", () => {
    const text = "Keep ~~real strikethrough~~ and the literal \\~ marker.";
    const r = lintVoice(text);
    expect(r.text).toBe(text);
    expect(rules(r)).not.toContain("render_safety");
  });
});

describe("voice linter: labelling meta and length target", () => {
  it("strips labelling meta-commentary", () => {
    const r = lintVoice("Bitkit Pay is planned, not shipped. Demo label is mine. Treat Pay as planned.");
    expect(r.text).not.toMatch(/Demo label is mine/i);
    expect(r.text).not.toMatch(/Treat Pay as planned/i);
    expect(rules(r)).toContain("labelling_meta");
  });

  it("records a soft length_target signal without rewriting", () => {
    const short = lintVoice("PKARR publishes keys as DNS packets.", { lengthTarget: { min: 600, max: 900 } });
    expect(short.text).toBe("PKARR publishes keys as DNS packets.");
    expect(rules(short)).toContain("length_target");
    const mid = "m".repeat(700);
    const ok = lintVoice(mid, { lengthTarget: { min: 600, max: 900 } });
    expect(ok.violations.filter((v) => v.rule === "length_target")).toHaveLength(0);
  });
});

describe("forbiddenHits (eval regexes)", () => {
  it("flags matches and reports invalid regexes", () => {
    const hits = forbiddenHits(
      "Great question! Here is the answer.",
      [
        { name: "opener_praise", pattern: "^\\s*(Great|Good) question" },
        { name: "ai_disclaimer", pattern: "\\bAs an AI\\b" },
        { name: "broken", pattern: "([unclosed" },
      ],
      "v000",
    );
    expect(hits.map((h) => h.rule)).toEqual(["opener_praise", "broken (invalid regex)"]);
    expect(hits.every((h) => h.item === "v000")).toBe(true);
  });
});
