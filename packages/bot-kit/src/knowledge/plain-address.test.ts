import { describe, expect, it } from "vitest";
import { isPlainAddress } from "./plain-address.js";

describe("isPlainAddress", () => {
  it.each([
    "/",
    "/docs/guide.html",
    "//docs//",
    "/caf%C3%A9/a%20b/Category:Foo&Bar",
    "/docs/C%23/intro",
    "/wiki/What_is_Pubky%3F",
    "/web/2026/https://other.invalid/doc",
    "/.well-known/a..b/.../v1.2.",
  ])("accepts %s", (path) => {
    expect(isPlainAddress(`https://example.invalid:8443${path}`)).toBe(true);
  });

  it.each([
    "https://user:x@example.invalid/doc",
    "https://x@example.invalid/doc",
    "https://example.invalid/doc?lang=de",
    "https://example.invalid/doc?",
    "https://example.invalid/doc#part",
    "https://example.invalid/doc;jsessionid=x",
    "https://example.invalid/doc%3Bjsessionid%3Dx",
    "https://example.invalid/doc%253Bjsessionid%253Dx",
    "https://example.invalid/doc%3Faccess_token%3Dx",
    "https://example.invalid/callback/access_token=x",
    "https://example.invalid/proxy/https://user:x@other.invalid/",
    "https://example.invalid/proxy/https:%2F%2Fuser:x%2Fy%40other.invalid",
    "https://user:x y@example.invalid:bad/",
    "https://example.invalid/a;jsessionid=x/../doc",
    "https://example.invalid/a%253Bjsessionid%253Dx/%2e%2e/doc",
    "https://example.invalid/x/../doc",
    "https://example.invalid/x/.%2E",
  ])("refuses %s", (url) => {
    expect(isPlainAddress(url)).toBe(false);
  });
});
