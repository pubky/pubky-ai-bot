import { describe, expect, it } from "vitest";
import { maySelectBelow, selectedByGlobs } from "./glob.js";
import { carriesCredentials, urlSecrecy } from "./url-credentials.js";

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
    // A value can start with a separator.
    "https://example.invalid/doc?password=?x",
    "https://example.invalid/doc?password=;x",
    "https://example.invalid/doc?a=1;password=x",
    "https://example.invalid/doc#password=?x",
    "https://example.invalid/doc?id_token_hint=x",
    "https://example.invalid/doc?client_assertion=x",
    "https://example.invalid/doc?password=#x",
    "https://example.invalid/doc;password=?x",
    // Names with other marks, with escapes that do not decode, or very long ones.
    "https://example.invalid/app#/access_token=x",
    "https://example.invalid/doc?user/password=x",
    "https://example.invalid/doc?user[password]=x",
    "https://example.invalid/doc?user[sig]=x",
    "https://example.invalid/doc?access_token[0]=x",
    "https://example.invalid/doc?caf%E9_api%5Fkey=x",
    "https://example.invalid/doc?%zz%70assword=x",
    `https://example.invalid/doc?${"a".repeat(500)}_password=x`,
    // Inside another value, encoded once or twice, or in an encoded path.
    "https://example.invalid/doc?next=https%3A%2F%2Fx.invalid%2F%3Faccess_token%3Dx",
    "https://example.invalid/doc?next=https%253A%252F%252Fx.invalid%252F%253Faccess_token%253Dx",
    "https://example.invalid/doc?next=https://x.invalid/?access_token=x",
    "https://example.invalid/doc%3Bjsessionid=x",
    // Generated values of ordinary names, whatever is escaped in them.
    "https://example.invalid/doc?code=4%2F0AX4XfWhFAKE51a9B8c7D6e5F4",
    "https://example.invalid/doc?session=FAKE51a9B8c7D6e5F4%3D%3D",
    "https://example.invalid/doc?key=;FAKE51a9B8c7D6e5F4",
    "https://example.invalid/doc?ticket=1234-5678-9012-3456",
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
    "https://example.invalid/doc?session=conference-2026-03-10",
    "https://example.invalid/doc?code=iso-8601-date-format",
    "https://example.invalid/doc?next=%2Fguide%3Fpage%3D2&q=a%3Db",
    "https://example.invalid/doc?title=caf%C3%A9&code=release-notes-2026",
    "https://example.invalid/doc?pagination_token=x&$skiptoken=y&cursorToken=z",
    "https://example.invalid/doc?q=access_token",
    "https://example.invalid/doc?pageToken=x&next_token=y",
    "https://example.invalid/doc?keyword=x&author=y&max_tokens=5",
  ])("leaves %s alone", (href) => {
    expect(carriesCredentials(new URL(href))).toBe(false);
  });
});

describe("urlSecrecy", () => {
  it.each([
    ["https://example.invalid/doc?session=9f8c2b7e4d1a6035", "unclear"],
    ["https://example.invalid/doc?session=9f8c2b7e4d1a6035&token=x", "secret"],
    ["https://example.invalid/doc?session=conference-2026-03-10", "none"],
    ["https://example.invalid/doc?next=https%3A%2F%2Fx.invalid%2F%3Faccess_token%3Dx", "unclear"],
  ])("tells a sure secret from a value that only looks like one: %s", (href, expected) => {
    expect(urlSecrecy(new URL(href))).toBe(expected);
  });

  it("reads a very long URL in one pass", () => {
    const started = performance.now();
    urlSecrecy(new URL(`https://example.invalid/doc?${";a=".repeat(200_000)}`));
    urlSecrecy(new URL(`https://example.invalid/doc?${"a;".repeat(200_000)}`));
    urlSecrecy(new URL(`https://example.invalid/doc?${"%2525".repeat(100_000)}=x`));
    urlSecrecy(new URL(`https://example.invalid/doc?${"a".repeat(400_000)}=x`));
    expect(performance.now() - started).toBeLessThan(1_000);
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
