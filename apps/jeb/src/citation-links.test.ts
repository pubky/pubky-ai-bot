import { renderPost } from "../../../tests/helpers/render-post.js";
import { describe, expect, it } from "vitest";
import { capCitationLinks } from "./citation-links.js";
import { composeReply } from "./compose.js";
import { lintVoice } from "./voice.js";
import type { AnswerMode } from "./modes.js";

const words = (text: string) => text.match(/w\d+q/g) ?? [];

/** The words of a text that are not part of an address, also when `https://a.co ,word` loses its space. */
const looseWords = (text: string) =>
  new Set(words(text.replace(/(?:https?|www|pubky)(?:[^\s<]| +(?=[.,!?;:]))*/gi, " ")));

const three = "https://a.example/1 https://a.example/2 https://a.example/3";
const reply = (text: string, modes: AnswerMode[] = []) => composeReply(text, new Set(modes), []).content;

describe("links of a composed reply", () => {
  it("keeps a paragraph after a link with a malformed title", () => {
    const text = `${three}\n\nSee [docs](https://d.example "Version 1.\n\nImportant: back up your keys.")`;
    expect(reply(text)).toContain("\n\nImportant: back up your keys.");
    expect(renderPost(reply(text)).links).toHaveLength(3);
    const angle = `${three}\n\nSee [docs](<https://d.example\nw1q> w2q) and w3q`;
    expect(renderPost(reply(angle)).links).toHaveLength(3);
    expect(words(reply(angle))).toEqual(["w1q", "w2q", "w3q"]);
  });

  it("counts every use of a reference and keeps the definition that the others need", () => {
    const definition = "\n\n[x]: https://docs.example/4";
    expect(reply(`[one][x] [two][x] [three][x] [four][x]${definition}`)).toBe(
      `[one][x] [two][x] [three][x] four${definition}`,
    );
    // Collapsed and shortcut uses, and a label in another case.
    const mixed = reply(`[one][X] [x][] [x], then [x] and [x][].${definition}`);
    expect(mixed).toBe(`[one][X] [x][] [x], then (x) and x.${definition}`);
    expect(renderPost(mixed).links).toHaveLength(3);
  });

  it("counts references and plain addresses in the order they are read", () => {
    expect(reply(`[first][x], then ${three}\n\n[x]: https://docs.example/4`)).toBe(
      "[first][x], then https://a.example/1 https://a.example/2 a.example/3\n\n[x]: https://docs.example/4",
    );
  });

  it("caps the final text, after every change that can form a link", () => {
    expect(reply(`${three}\n\nRead **https**://docs.example/4 now`)).toBe(`${three}\n\nRead docs.example/4 now`);
    expect(reply(`${three}\n\nRead https://www.www.example.com/guide now`)).toBe(
      `${three}\n\nRead example.com/guide now`,
    );
    // A cut in the middle of a code block shows its addresses as links.
    const code = `\`https://a.example/4 https://a.example/5 https://a.example/6 ${"word ".repeat(400)}\``;
    expect(lintVoice(`${three} ${code}`).violations.filter((v) => v.rule === "citation_cap")).toEqual([]);
    expect(renderPost(reply(`${three} ${code}`)).links).toHaveLength(3);
  });

  it("finds an address whose scheme is escaped or encoded", () => {
    for (const address of [
      "https\\://a.example/4",
      "https&#58;//a.example/4",
      "https&colon;&sol;&#x2f;a.example/4",
      "[https://a.example/4",
      "www\\.a.example/4",
    ]) {
      const text = `${three}\n\nRead ${address} w1q`;
      expect(renderPost(text).links, address).toHaveLength(4);
      expect(renderPost(reply(text)).links, address).toHaveLength(3);
      expect(words(reply(text)), address).toEqual(["w1q"]);
    }
  });

  it("reads escaped backticks and backslashes in code like the App", () => {
    const links = (text: string) => renderPost(reply(text)).links;
    expect(reply("See https://a.co/1 https://a.co/2 https://a.co/3 \\`https://a.co/4\\`")).toBe(
      "See https://a.co/1 https://a.co/2 https://a.co/3 \\`a.co/4\\`",
    );
    // The backslash is code here, so the link after it counts.
    expect(links("https://a.co/1 https://a.co/2 https://a.co/3 `\\` https://a.co/4 `x`")).toHaveLength(3);
    // An escaped backslash does not escape the backtick after it, so this address is code.
    const code = "https://a.co/1 https://a.co/2 https://a.co/3 \\\\`https://a.co/4`";
    expect(reply(code)).toBe(code);
  });

  it("counts the inner links of a link that contains others", () => {
    const text =
      "[a [b](https://inner1.co/x) c [d](https://inner2.co/x)](https://outer.co/x) https://a.co/3 https://a.co/4";
    expect(renderPost(text).links).toHaveLength(5);
    expect(renderPost(reply(text)).links).toEqual(["https://inner1.co/x", "https://inner2.co/x", "https://outer.co/x"]);
    expect(reply(text)).toMatch(/ a\.co\/3 a\.co\/4$/);
  });

  it("unlinks a long destination and a title with escaped quotes", () => {
    expect(reply(`${three} [click](https://a.co/4 "say \\"hi\\"") now`)).toBe(`${three} click now`);
    const long = `[click](https://a.co/${"x".repeat(3_000)})`;
    expect(lintVoice(`${three} ${long} now`).text).toBe(`${three} click now`);
  });

  it("keeps every cell of a table row and counts the links in it", () => {
    const table = (row: string) => `| a | b | c | d | e |\n|---|---|---|---|---|\n${row}`;
    expect(reply(table("| https://a.co/1 | https://a.co/2 | https://a.co/3 | https://a.co/4 | Notes |"))).toBe(
      table("| https://a.co/1 | https://a.co/2 | https://a.co/3 | a.co/4 | Notes |"),
    );
    expect(reply(`${three}\n\n| a |\n|---|\n|www.example.com|`)).toBe(`${three}\n\n| a |\n|---|\n|example.com|`);
  });

  it("keeps every item of a list, with its own remark", () => {
    const repo = (name: string) => `- https://github.example/${name}`;
    const list = [repo("core"), repo("app"), repo("ring")].join("\n");
    expect(reply(`${list}\n${repo("paykit")} is not released yet\n${repo("noise")}`)).toBe(
      `${list}\n- github.example/paykit is not released yet\n- github.example/noise`,
    );
  });

  it("keeps a number as a mark", () => {
    expect(reply(`${three}\n\nNexus indexes it [4](https://a.example/4) and [5][x].\n\n[x]: https://a.example/5`)).toBe(
      `${three}\n\nNexus indexes it (4) and (5).\n\n[x]: https://a.example/5`,
    );
  });

  it("shows the marks of a dropped address and does not format them", () => {
    const text = reply(`${three}\n\nOpen https://hs.example/pub/_/index.html or https://hs.example/*/a~b/_/x_y now`);
    expect(renderPost(text).text).toContain("Open hs.example/pub/_/index.html or hs.example/*/a~b/_/x_y now");
  });

  it("does not count or change a raw pubky address, which the App does not link", () => {
    const text = `Write it as pubky://alice/pub/my.app/file.txt or pubky://bob/pub/my.app/b.txt. ${three}`;
    expect(reply(text)).toBe(text);
  });

  it("does not cut a long reply inside an address", () => {
    const text = `${"Homeservers keep data, and Nexus indexes it, ".repeat(43)}see https://docs.example.com/a.b/guide.html now`;
    for (let extra = 0; extra < 60; extra += 1) {
      const { content } = composeReply(`${"x ".repeat(extra)}${text}`, new Set(), []);
      expect(content.length).toBeLessThanOrEqual(2_000);
      // The whole address, or nothing of it.
      expect(content.replace("https://docs.example.com/a.b/guide.html", "")).not.toMatch(/https?:|docs\.example/);
    }
  });

  it("leaves a text that is too heavy to parse as it is", () => {
    const guide = "Read https://docs.example/guide first, then [the API][x] and [health](https://docs.example/health).";
    const code = "```sh\ncurl https://api.example/health\n```";
    const steps = Array.from({ length: 400 }, (_, n) => `- step ${n} reads one more page`).join("\n");
    const text = `${guide}\n\n${code}\n\n${steps}\n\n${three}\n\n[x]: https://docs.example/api`;
    expect(text.length).toBeGreaterThan(10_000);
    expect(composeReply(text, new Set(["deep"]), []).content).toBe(text);
    // A short reply is cut first, and the cap holds for what is left of it.
    expect(renderPost(reply(`${three} https://a.example/4 ${text}`)).links).toHaveLength(3);
  });

  it.each(["\n", "\r", "\r\n"])("does not parse thousands of short lines that end with %j", (end) => {
    const text = `${three} [https://b.example](https://b.example)\n> a\n${`a${end}`.repeat(3_200)}x`;
    expect(text.length).toBeLessThan(10_000);
    // The fourth link stays, so nothing was parsed. A short reply is parsed after its cut.
    expect(composeReply(text, new Set(["deep"]), []).content).toBe(text);
    expect(renderPost(reply(text)).links).toHaveLength(3);
  });

  it("caps repeated prefixes and a long run of dots", () => {
    for (const prefix of ["https://", "https\\://", "www.", "www\\."]) {
      expect(renderPost(reply(`${three} ${prefix.repeat(8)}a.co`)).links, prefix).toHaveLength(3);
    }
    const references = "[one][x] [two][x] [three][x] [four][x]\n\n[x]: https://docs.example/4";
    expect(renderPost(reply(`${references}\n\n${".".repeat(1_001)}`)).links).toHaveLength(3);
  });

  it("keeps the words around a very long address", () => {
    const text = `${three} [guide](https://d.org/${"x".repeat(4_200)}) Back up your keys.`;
    expect(reply(text)).toBe(`${three} guide Back up your keys.`);
  });

  it("records a dropped link once", () => {
    const { violations } = composeReply(`${three} and [https://b.example](https://b.example)`, new Set(), []);
    expect(violations.filter((v) => v.rule === "citation_cap")).toEqual([
      { rule: "citation_cap", detail: "dropped citation 4 (cap 3): [https://b.example](https://b.example)" },
    ]);
  });

  it("does not hold up the process with hostile text", () => {
    const hostile: Record<string, (n: number) => string> = {
      commas: (n) => `${",".repeat(n * 2)}see https://d.example`,
      "spaced commas": (n) => `${", ".repeat(n / 2)}see https://d.example`,
      dots: (n) => `https://d.example/${".".repeat(n)}x`,
      references: (n) => `https://d.example/${"&amp;".repeat(n / 5)}x`,
      brackets: (n) => "[".repeat(n),
      "nested brackets": (n) => "[".repeat(n / 2) + "]".repeat(n / 2),
      "open links": (n) => "[a](".repeat(n / 4),
      "reference marks": (n) => "[a][b]".repeat(n / 6),
      "links in links": (n) => `${"[a ".repeat(n / 24)}${"](https://d.example/)".repeat(n / 24)}`,
      quotes: (n) => `${">".repeat(n)} a`,
      lists: (n) => `${"- ".repeat(n / 2)}a`,
      emphasis: (n) => "**a*b".repeat(n / 5),
      comments: (n) => "<!--".repeat(n / 4),
      backticks: (n) => "`a``b```c".repeat(n / 9),
      parentheses: (n) => `https://d.example/(${")".repeat(n)}`,
      addresses: (n) => "https://d.example/x ".repeat(n / 20),
      entities: (n) => "&_;".repeat(n / 3),
      "dense emphasis": (n) => "*a_".repeat(n / 3),
      "an open bracket": (n) => `[ ${"words ".repeat(n / 6)}`,
      "lines after a quote": (n) => `\n> a\n${"a\n".repeat(n / 2)}`,
    };
    for (const [name, shape] of Object.entries(hostile)) {
      // As heavy as a text may be to get parsed, with ordinary words after the marks, and far beyond that.
      const marks = shape(10_000).slice(0, 2_000);
      const texts = [`${marks} ${"word ".repeat(1_500)}`, shape(9_500), shape(50_000), shape(300)];
      for (const text of texts) {
        const started = performance.now();
        composeReply(`${three} https://a.example/4 ${text}`, new Set(["deep"]), []);
        expect(performance.now() - started, name).toBeLessThan(2_000);
      }
    }
  }, 60_000);

  it.each([24, 90, 700])("reads %i entities that are none in no time", (count) => {
    const started = performance.now();
    reply(`${three} https://a.example/4 ${"&_;".repeat(count)} ${"word ".repeat(225)}`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

/** Parts of replies that have been read wrongly before. `§` becomes a number, so every word is unique. */
const PARTS = [
  "https://a.example/§",
  "https://en.wikipedia.org/wiki/Foo_(bar)",
  "http://www.npmjs.com/package/x",
  "www.npmjs.com/x",
  "<https://a.example/§>",
  "[w§q](https://a.example/§)",
  "[Vec<T>](https://a.example/§)",
  "[arr [0]](https://a.example/§)",
  "[https://a.example/9](https://a.example/9)",
  "[![w§q](https://a.example/l.png)](https://a.example/§)",
  "[w§q](https://a.example/§ 'title')",
  "[w§q](<https://a.example/§>)",
  "[a <https://a.example/§> w§q](https://a.example/§)",
  '[w§q](https://a.example/§ "w§q\n\nw§q")',
  "[w§q](<https://a.example/§\nw§q>)",
  "[w§q](https://a.example/§ w§q)",
  "[w§q][1]",
  "[w§q][ 1 ]",
  "[1][]",
  "[1]",
  "[w§q][4]",
  "[4]",
  "[w§q][X Y]",
  "![w§q][4]",
  "![w§q](https://a.example/§)",
  "\n\n[1]: https://a.example/§\n\n",
  "\n[1]: https://a.example/§\n",
  "\n\n[4]: <https://a.example/§> 'title'\n",
  "\n\n[x  y]:\nhttps://a.example/§\n\n",
  "\n[4]: https://a.example/§ - w§q guide\n",
  "\n[^4]: https://a.example/§ explains w§q storage.\n",
  "[^4]",
  "`https://a.example/§`",
  "\n```\nhttps://a.example/§ w§q\n```\n",
  "\n~~~\nw§q\n",
  "``` ",
  "`",
  "``",
  "`rows[0][4]`",
  "**https**://a.example/§",
  "**https://a.example/§**",
  "_https://a.example/§_",
  "*",
  "**",
  "_",
  "~",
  "~~",
  "https\\://a.example/§",
  "https:\\/\\/a.example/§",
  "https&#58;//a.example/§",
  "https&colon;//a.example/§",
  "www&#46;a.example/§",
  "https://www.www.a.example/§",
  "https://a.example/§&amp;x=1;",
  "https://a.example/§&copy",
  '"https://a.example/§"',
  "(see https://a.example/§)",
  "https://a.example/§, https://a.example/§,",
  "https://a.example/§; https://a.example/§",
  "\n- https://a.example/§\n- https://a.example/§\n- https://a.example/§\n",
  "\n1. https://a.example/§\n2. https://a.example/§\n",
  "请看https://a.example/§，然后w§q。",
  "https://<your-key>/",
  "https://a.example/§<br>",
  '<a href="https://a.example/§">w§q</a>',
  "\n<div>\nhttps://a.example/§\n</div>\n",
  "http://localhost:6288",
  "http://127.0.0.1:8080/x",
  "https://bücher.example/x",
  "https://user@a.example/§",
  `pubky://${"a".repeat(52)}/pub/x`,
  "\n\n| w§q | b |\n|---|---|\n| w§q | https://a.example/§ |\n| ` | https://a.example/§ ` |\n\n",
  "\n> ```\n> w§q\n\n",
  "\n> https://a.example/§\nw§q\n",
  "\n- a ` b\n",
  "w§q",
  "w§q",
  "w§q",
  "and",
  ",",
  ". ",
  " ",
  " ",
  "\n",
  "\n\n",
  "\n    ",
  "- ",
  "1. ",
  "# ",
  "> ",
  "[",
  "]",
  "(",
  ")",
  "\\[",
  "\\",
  "!",
  "<",
  ">",
  "|",
  "&",
  ":",
  "//",
  "https",
  "[rel](/docs)",
  "[m](mailto:a@b.example)",
  "me@https://a.example/§",
];

/** A repeatable random number source. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % below;
  };
}

describe("links of a random reply", () => {
  // JEB_CITATION_CASES and JEB_CITATION_SEED search further than a normal test run.
  const cases = Number(process.env.JEB_CITATION_CASES ?? 500);
  const random = randomFrom(Number(process.env.JEB_CITATION_SEED ?? 1));
  const timeout = 10_000 + cases * 20;
  let number = 0;
  const markdown = (parts: number) =>
    Array.from({ length: parts }, () => PARTS[random(PARTS.length)]! + (random(3) === 0 ? " " : ""))
      .join("")
      // An open comment or declaration hides the text up to the next `>`, wherever that is.
      .replaceAll("<!", "< !")
      .replaceAll("§", () => String((number += 1)));

  it(
    "never has more links than the cap, and shows every word that it showed before",
    () => {
      for (let i = 0; i < cases; i += 1) {
        const text = markdown(3 + random(22));
        const cap = random(5);
        const capped = capCitationLinks(text, cap).text;
        const after = renderPost(capped);
        expect(after.links.length, JSON.stringify({ cap, text, capped })).toBeLessThanOrEqual(cap);
        const loose = looseWords(text);
        const shownBefore = words(renderPost(text).text).filter((word) => loose.has(word));
        const shownAfter = words(after.text).filter((word) => shownBefore.includes(word));
        expect(shownAfter, JSON.stringify({ cap, text, capped })).toEqual(shownBefore);
        expect(capped.length).toBeLessThanOrEqual(text.length);
      }
    },
    timeout,
  );

  it(
    "holds for the final post in every mode",
    () => {
      const sources = Array.from({ length: 9 }, (_, i) => `https://s.example/${i}`);
      for (let i = 0; i < cases; i += 1) {
        const long = random(3) === 0;
        const text = markdown(long ? 120 + random(200) : 3 + random(22));
        const modes = new Set((["deep", "sources"] as const).filter(() => random(2) === 0));
        const quotaPrefix = random(3) === 0 ? "This is my last reply today." : undefined;
        const { content } = composeReply(text, modes, sources, { quotaPrefix });
        const at = JSON.stringify({ modes: [...modes], quotaPrefix, links: renderPost(content).links, content, text });
        const isTooHeavy = content.length > 10_000 || (content.match(/\r\n|[\r\n!-/:-@[-`{-~]/g)?.length ?? 0) > 1_200;
        const cap = isTooHeavy ? Infinity : modes.has("sources") ? 8 : 3;
        expect(renderPost(content).links.length, at).toBeLessThanOrEqual(cap);
        expect(content.length, at).toBeLessThanOrEqual(modes.has("deep") ? 50_000 : 2_000);
        // A short reply can be cut, but it loses nothing in between.
        const loose = looseWords(text);
        const left = words(content).filter((word) => loose.has(word));
        const lost = [...loose].slice(0, left.length).find((word, index) => word !== left[index]);
        expect(lost, at).toBeUndefined();
      }
    },
    timeout,
  );
});
