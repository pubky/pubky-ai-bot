import { describe, expect, it } from "vitest";
import {
  AUTO_ARTIFACT_APPROVER,
  autoArtifactSourceMention,
  interactionArtifactApprover,
  isAutoArtifactApprover,
} from "./approval.js";

describe("Jeb artifact tag approval", () => {
  it("names the auto artifact approver", () => {
    const mention = `pubky://${"a".repeat(52)}/pub/pubky.app/posts/0000000000001`;
    const target = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/0000000000002`;
    expect(isAutoArtifactApprover(AUTO_ARTIFACT_APPROVER)).toBe(true);
    expect(autoArtifactSourceMention(AUTO_ARTIFACT_APPROVER, target)).toBe(target);
    const interaction = interactionArtifactApprover(mention);
    expect(isAutoArtifactApprover(interaction)).toBe(true);
    expect(autoArtifactSourceMention(interaction, target)).toBe(mention);
    expect(autoArtifactSourceMention("jeb-interaction:not-a-uri", target)).toBeNull();
    expect(isAutoArtifactApprover("op")).toBe(false);
  });

  it("preserves a Social v1 interaction source and rejects non-post addresses", () => {
    const source = "pubky://a5c5o4eocnk98c7u4fcayrduwgbu5kqy7qphcfs7trxqbcxcngko/pub/social/v1/posts/00363DRJZP1EC";
    const target = `pubky://${"b".repeat(52)}/pub/pubky.app/posts/0000000000002`;
    expect(autoArtifactSourceMention(interactionArtifactApprover(source), target)).toBe(source);
    for (const invalid of [source + "?q=1", source + "/00363DRJZP1ED.json", source.replace("/pub/", "/priv/")]) {
      expect(autoArtifactSourceMention(interactionArtifactApprover(invalid), target)).toBeNull();
    }
  });
});
