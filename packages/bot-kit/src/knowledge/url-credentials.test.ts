import { describe, expect, it } from "vitest";
import { maySelectBelow, selectedByGlobs } from "./glob.js";
import { carriesCredentials } from "./url-credentials.js";

describe("carriesCredentials", () => {
  it.each([
    "https://u@example.invalid/doc",
    "https://u:p@example.invalid/doc",
    "https://example.invalid/doc?access_token=x",
    "https://example.invalid/doc?ref=main&Access-Token=x",
    "https://example.invalid/doc?access%5Ftoken=x",
    "https://example.invalid/doc?a=1&amp;access_token=x",
    "https://example.invalid/doc#access_token=x",
    "https://example.invalid/doc#/route?id_token=x",
    "https://example.invalid/doc?apiKey=x",
    "https://example.invalid/doc?secret_key=x",
    "https://example.invalid/doc?subscription-key=x",
    "https://example.invalid/doc?rlkey=x",
    "https://example.invalid/doc?PHPSESSID=x",
    "https://example.invalid/doc;jsessionid=x/page",
    "https://example.invalid/doc?key=AIzaSyA1234567890abcdef",
    "https://example.invalid/doc?code=a1B2c3D4e5F6g7H8i9==",
    "https://example.invalid/doc?client_secret=x",
    "https://example.invalid/doc?X-Amz-Signature=x",
    "https://example.invalid/doc?X-Goog-Credential=x",
    "https://example.invalid/doc?AWSAccessKeyId=x",
    "https://example.invalid/doc?sig=x",
  ])("finds the secret in %s", (href) => {
    expect(carriesCredentials(new URL(href))).toBe(true);
  });

  it.each([
    "https://example.invalid/access_token/doc",
    "https://example.invalid/doc?ref=main&page=2#token-list",
    "https://example.invalid/doc#authorization",
    "https://example.invalid/doc?token=",
    "https://example.invalid/doc?session=2026&key=ArrowDown&code=404",
    "https://example.invalid/doc?pagination_token=x&$skiptoken=y&cursorToken=z",
    "https://example.invalid/doc?q=access_token",
    "https://example.invalid/doc?pageToken=x&next_token=y",
    "https://example.invalid/doc?keyword=x&author=y&max_tokens=5",
  ])("leaves %s alone", (href) => {
    expect(carriesCredentials(new URL(href))).toBe(false);
  });
});

describe("maySelectBelow", () => {
  it.each([
    ["docs", ["docs/**/*.md"], [], true],
    ["docs/guides", ["docs/**/*.md"], [], true],
    ["a", ["a/b/c.md"], [], true],
    ["a/b", ["a/*/c.md"], [], true],
    ["any/depth", ["**/*.md"], [], true],
    ["DOCS", ["docs/*.md"], [], true],
    // The pattern ends in a final sigma once lowercased, the directory does not.
    ["ΟΣΛΟ", ["ΟΣ*/*.md"], [], true],
    ["cache", ["docs/**/*.md"], [], false],
    ["docs/guides", ["docs/gu*.md"], [], false],
    ["docs/guides", ["docs/*.md", "README.md"], [], false],
    ["private", ["**/*.md"], ["private/**"], false],
    ["private/deep", ["**/*.md"], ["private/**"], false],
    ["privateer", ["**/*.md"], ["private/**"], true],
    ["", ["docs/*.md"], ["**"], true],
  ] as const)("%s below %j without %j: %s", (dir, include, exclude, expected) => {
    expect(maySelectBelow(dir, [...include], [...exclude])).toBe(expected);
  });

  it("never denies a directory that holds a selected file", () => {
    const names = ["a", "B", "ΟΣΛΟ", "ς", "İx", "ß"];
    const patterns = ["**/*.md", "*/*.md", "a/**", "A/*/x.md", "ΟΣ*/*.md", "σ/*.md", "i*/x.md", "?/x.md", "a**/x.md"];
    const dirs = names.flatMap((name) => [name, ...names.map((child) => `${name}/${child}`)]);
    const holding = patterns.flatMap((include) =>
      dirs.filter((dir) => selectedByGlobs(`${dir}/x.md`, [include], [])).map((dir) => ({ include, dir })),
    );
    expect(holding.length).toBeGreaterThan(patterns.length);
    expect(holding.filter(({ include, dir }) => !maySelectBelow(dir, [include], []))).toEqual([]);
  });
});
