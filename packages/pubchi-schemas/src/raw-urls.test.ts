import { describe, expect, it } from "vitest";
import { PubchiCitationSchema } from "./answer.js";
import { PubchiConfigBrainV1Schema } from "./config.js";
import { parseBrainRefV1 } from "./tenant.js";

describe("Pubchi URL validation before normalization", () => {
  it("applies endpoint policy to the original value", () => {
    const brain = {
      adapter: "vercel-ai",
      execution: "self-hosted",
      provider_id: "ollama",
      model_id: "local",
      endpoint: "http://127.0.0.1:11434",
    };
    expect(parseBrainRefV1(brain).ok).toBe(true);
    const padded = { ...brain, endpoint: " " + brain.endpoint };
    expect(parseBrainRefV1(padded)).toMatchObject({ ok: false, code: "BRAIN_FORBIDDEN" });
    expect(
      PubchiConfigBrainV1Schema.safeParse({
        ...padded,
        send_public_graph_context: false,
        send_public_web_context: false,
      }).success,
    ).toBe(false);
  });

  it("requires a literal HTTPS prefix for citations", () => {
    const citation = { kind: "web", title: "Docs", url: "https://example.com/" };
    expect(PubchiCitationSchema.parse(citation)).toEqual(citation);
    expect(PubchiCitationSchema.safeParse({ ...citation, url: " " + citation.url }).success).toBe(false);
  });
});
