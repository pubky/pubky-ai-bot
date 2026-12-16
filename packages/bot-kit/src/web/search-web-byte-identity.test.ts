import { z } from "zod";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SEARCH_WEB_TOOL_NAME, createSearchWebTool, searchWebParameters } from "@pubky/bot-kit";

const FIXTURE = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "search-web.fixture.json"), "utf8"),
) as {
  name: string;
  description: string;
  parameters: unknown;
};

describe("search_web tool definition", () => {
  it("matches the recorded tool catalog", () => {
    const tool = createSearchWebTool({
      cfg: {
        webProvider: "kimi",
        webTimeoutMs: 1,
        webPerMentionCap: 1,
        webDailyCeiling: 1,
        webAllowedAuthorities: new Set(["S"]),
        webFetchMaxChars: 1,
        webPriceBasicUsd: 0.002,
        webPriceProUsd: 0.003,
        webPriceFetchUsd: 0.002,
      },
      storeSwitchOn: async () => false,
    });
    expect({
      name: SEARCH_WEB_TOOL_NAME,
      description: tool.description,
      parameters: z.toJSONSchema(searchWebParameters, { io: "input", target: "draft-7" }),
    }).toEqual(FIXTURE);
  });

  it("does not rewrite a URL before the exact fetch check", () => {
    const url = " https://example.com/document";
    expect(searchWebParameters.parse({ url }).url).toBe(url);
  });

  it("enforces the reported integer limit", () => {
    for (const limit of [0, 1.5, 21]) expect(searchWebParameters.safeParse({ limit }).success).toBe(false);
    for (const limit of [1, 20]) expect(searchWebParameters.safeParse({ limit }).success).toBe(true);
  });
});
