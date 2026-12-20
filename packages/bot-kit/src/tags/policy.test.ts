import { registerScrubEnvironment } from "../security/secret-scrub.js";
import { describe, expect, it } from "vitest";
import {
  filterOpenTags,
  isValidOpenTagLabel,
  preferExistingTags,
  recordOpenTagDenial,
  rejectOpenTagReason,
  TAG_STYLE_MAX_CHARS,
} from "./policy.js";
import { isDeniedPersonTag, isDeniedSlurTag } from "./denylist.js";

registerScrubEnvironment({});

describe("open tag style rules", () => {
  it("accepts lowercase hyphenated labels within the spec cap", () => {
    expect(isValidOpenTagLabel("pubky")).toBe(true);
    expect(isValidOpenTagLabel("pubky-weekly")).toBe(true);
    expect(isValidOpenTagLabel("nexus-scout")).toBe(true);
    expect(isValidOpenTagLabel("a".repeat(20))).toBe(true);
  });

  it("rejects uppercase, spaces, extra words, and overlong labels", () => {
    expect(isValidOpenTagLabel("Pubky")).toBe(false);
    expect(isValidOpenTagLabel("pubky weekly")).toBe(false);
    expect(isValidOpenTagLabel("a_b")).toBe(false);
    expect(isValidOpenTagLabel("one-two-three-four")).toBe(false);
    expect(isValidOpenTagLabel("a--b")).toBe(false);
    expect(isValidOpenTagLabel("")).toBe(false);
    expect(isValidOpenTagLabel("x".repeat(21))).toBe(false);
    expect(TAG_STYLE_MAX_CHARS).toBe(32);
  });
});

describe("tag denylist", () => {
  it("rejects slurs and slur compounds", () => {
    expect(isDeniedSlurTag("nigger")).toBe(true);
    expect(isDeniedSlurTag("faggot")).toBe(true);
    expect(rejectOpenTagReason("nigger")).toBe("denylist-slur");
    expect(filterOpenTags(["nigger", "pubky"])).toEqual(["pubky"]);
  });

  it("rejects person names, handles, and pubky ids", () => {
    expect(isDeniedPersonTag("john-carvalho")).toBe(true);
    expect(isDeniedPersonTag("bitcoinerrorlog")).toBe(true);
    expect(isDeniedPersonTag("@alice", ["Alice"])).toBe(true);
    expect(isDeniedPersonTag("alice", ["Alice"])).toBe(false);
    expect(isDeniedPersonTag("pubky", ["Pubky"])).toBe(false);
    expect(isDeniedPersonTag("satoshi", ["Satoshi"])).toBe(false);
    expect(isDeniedPersonTag("paolo-ardoino", ["Paolo Ardoino"])).toBe(true);
    const pk = "a".repeat(52);
    expect(isDeniedPersonTag(pk)).toBe(true);
    expect(isDeniedPersonTag(pk, [pk])).toBe(true);
    expect(rejectOpenTagReason(pk)).toBe("style");
    expect(isDeniedPersonTag("9o6xrx8w", ["9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y"])).toBe(true);
    expect(
      rejectOpenTagReason("9o6xrx8w", { personTokens: ["9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y"] }),
    ).toBe("denylist-person");
  });

  it("caps at 5 and remaps to an existing Nexus tag", () => {
    const got = filterOpenTags(["pubky", "bitkit", "paykit", "graph", "locks", "loopky"]);
    expect(got).toEqual(["pubky", "bitkit", "paykit", "graph", "locks"]);
    expect(preferExistingTags(["pubky_weekly", "homeserver"], ["pubky-weekly", "homeserver"])).toEqual([
      "pubky-weekly",
      "homeserver",
    ]);
  });

  it("does not increment secret-scrubber twice at the caller", () => {
    const hits: string[] = [];
    recordOpenTagDenial("secret-scrubber", (rule) => hits.push(rule));
    expect(hits).toEqual([]);
    recordOpenTagDenial("denylist-slur", (rule) => hits.push(rule));
    expect(hits).toEqual(["denylist-slur"]);
  });
});
