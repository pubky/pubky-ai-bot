import { describe, expect, it } from "vitest";
import { pageUrl } from "./page-url.js";

describe("pageUrl", () => {
  it.each([
    "https://example.invalid/",
    "https://example.invalid:8443/docs/guide.html",
    "https://example.invalid//docs//",
    "https://example.invalid/caf%C3%A9/a%20b/@user/Category:Foo&Bar",
    "https://example.invalid/web/2026/https://other.invalid/@user/doc",
    "https://example.invalid/docs/C%23/intro",
    "https://example.invalid/npm:@scope/package@1.2.3/readme",
    "https://example.invalid/npm:zod@4/readme",
    "https://example.invalid/shop/sort=price/a%26b",
  ])("keeps %s", (url) => {
    expect(pageUrl(new URL(url)).href).toBe(url);
  });

  it.each([
    ["https://user:SECRET@example.invalid/doc", "/doc"],
    ["https://SECRET@example.invalid/doc", "/doc"],
    ["https://example.invalid/doc?anything=SECRET", "/doc"],
    ["https://example.invalid/doc#SECRET", "/doc"],
    ["https://example.invalid/doc;jsessionid=SECRET", "/doc"],
    ["https://example.invalid/doc;v=1/more;password=?SECRET", "/doc"],
    ["https://example.invalid/doc%3Bjsessionid%3DSECRET", "/doc"],
    ["https://example.invalid/doc%253Bjsessionid%253DSECRET", "/doc"],
    ["https://example.invalid/doc%25253Bjsessionid%25253DSECRET", "/doc"],
    ["https://example.invalid/doc%3Faccess_token%3DSECRET", "/doc"],
    ["https://example.invalid/doc%3FSECRET", "/doc"],
    ["https://example.invalid/doc%23access_token=SECRET", "/doc"],
    ["https://example.invalid/C%23/doc%2526token%253DSECRET", "/C%23/doc"],
    ["https://example.invalid/doc&token=SECRET", "/doc"],
    ["https://example.invalid/proxy/https://user:SECRET@other.invalid/", "/proxy/https"],
    ["https://example.invalid/proxy/https://user:SECRET%2Fx@other.invalid/guide", "/proxy/https"],
    ["https://example.invalid/proxy/https://us:er:SECRET@other.invalid/", "/proxy/https"],
    ["https://example.invalid/proxy/https://SECRET@other.invalid/", "/proxy/https"],
    ["https://example.invalid/proxy/https:/SECRET@other.invalid/", "/proxy/https"],
    ["https://example.invalid/proxy/https:///SECRET@other.invalid/", "/proxy/https"],
    ["https://example.invalid/proxy/https://SECRET%2Fx%40other.invalid/", "/proxy/https"],
    ["https://example.invalid/proxy/https%3A%2F%2Fuser%3ASECRET%40other.invalid", "/proxy/https"],
    ["https://example.invalid/proxy/https%3A%2F%2Fuser%3ASECRET%252Fx%40other.invalid%2Fguide", "/proxy/https"],
    ["https://example.invalid/proxy/https%253A%252F%252Fuser%253ASECRET%2540other.invalid", "/proxy/https"],
    [`https://example.invalid/proxy/https://user:${"SECRET".repeat(100)}@other.invalid/`, "/proxy/https"],
    ["https://example.invalid//;SECRET", "//"],
    ["https://example.invalid/;SECRET", "/"],
  ])("shortens %s", (url, path) => {
    expect(pageUrl(new URL(url)).href).toBe(`https://example.invalid${path}`);
  });

  it("stays fast on long paths", () => {
    const started = performance.now();
    for (const part of [":", "%3a", "://", "%3a%2f%2f", ":a", "/", "@", "a", ":/", "%23", "%26a", "%25", "%2525"]) {
      pageUrl(new URL(`https://example.invalid/${part.repeat(300_000)}`));
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
