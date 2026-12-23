import { describe, expect, it } from "vitest";
import { fitEvidence } from "./fit-evidence.js";

const url = (n: number) => `https://docs.example/${"section-".repeat(6)}${n}`;
const passage = (n: number, length = 2_520) => ({
  content: `passage ${n} ${"word ".repeat(length / 5)}`,
  title: `Title ${n}`,
  source_url: url(n),
});

describe("fitEvidence", () => {
  it("returns a value that fits unchanged", () => {
    const value = { chunks: [passage(1)], note: "x" };
    expect(fitEvidence(value, 10_000)).toBe(JSON.stringify(value));
    expect(fitEvidence(undefined, 100)).toBe("");
  });

  it("gives every passage it keeps a complete source, wherever the limit falls", () => {
    const chunks = [1, 2, 3].map((n) => passage(n));
    for (let max = 400; max < 8_400; max += 7) {
      const json = fitEvidence({ query: "q", chunks, truncated: false }, max);
      expect(json.length).toBeLessThanOrEqual(max);
      const kept = (JSON.parse(json) as { chunks: typeof chunks }).chunks;
      expect(kept.length).toBeGreaterThan(0);
      for (const [i, chunk] of kept.entries()) {
        expect(chunk.source_url).toBe(url(i + 1));
        expect(chunk.content.startsWith(`passage ${i + 1} `)).toBe(true);
      }
    }
  });

  it("cuts the text of nested items, never their address", () => {
    const uri = `pubky://${"a".repeat(52)}/pub/social/v1/posts/0032W6CBGDBP0`;
    const posts = [{ details: { uri, content: '"quoted" \n'.repeat(400) } }];
    const kept = JSON.parse(fitEvidence(posts, 900)) as { items: typeof posts };
    expect(kept.items[0]?.details.uri).toBe(uri);
  });

  it("does not end in part of an address when nothing can be kept whole", () => {
    const text = `${"word ".repeat(20)}${url(1)}`;
    for (let max = 90; max < 150; max += 1) expect(fitEvidence(text, max)).not.toMatch(/https:\S*$/);
  });

  it("does not end a cut passage in part of an address", () => {
    const content = `${"word ".repeat(60)}[homeservers](${url(1)}) ${"word ".repeat(300)}`;
    for (let max = 420; max < 620; max += 1) {
      const json = fitEvidence({ chunks: [{ content, source_url: url(2) }] }, max);
      expect(json).not.toMatch(/https:[^ "]*…/);
    }
  });

  it("fills the list it measured, also when another field has the same name", () => {
    const posts = [passage(1), passage(2)];
    const kept = JSON.parse(fitEvidence({ root: { posts: [] }, posts }, 3_500)) as { root: unknown; posts: unknown[] };
    expect(kept.root).toEqual({ posts: [] });
    expect(kept.posts).toHaveLength(2);
  });

  it("does not throw on values that are not plain JSON", () => {
    const cycle: Record<string, unknown> = { chunks: ["x".repeat(500)] };
    cycle.self = cycle;
    let deep: unknown = "x".repeat(500);
    for (let i = 0; i < 20_000; i += 1) deep = [deep];
    for (const value of [cycle, [1n, "x".repeat(500)], deep, null, "x".repeat(500), 12, new Error("x".repeat(500))]) {
      expect(fitEvidence(value, 100).length).toBeLessThanOrEqual(100);
    }
  });

  it("does not cut a character in half", () => {
    for (let max = 700; max < 720; max += 1) {
      const json = fitEvidence({ chunks: [{ content: `a ${"😀".repeat(2_000)}`, source_url: url(1) }] }, max);
      expect(json).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|\\ud83d/i);
    }
  });
});
