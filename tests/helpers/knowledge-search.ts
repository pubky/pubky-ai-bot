import { vi } from "vitest";
import * as knowledge from "../../apps/jeb/src/knowledge/tool.js";

export function stubSearch(result: knowledge.SearchKnowledgeResult = matchingSource()) {
  const { binder } = knowledge.createSearchKnowledgeExecute({});
  vi.spyOn(knowledge, "createSearchKnowledgeExecute").mockReturnValue({ binder, execute: async () => result });
}

export function matchingSource(
  content = "A retrieved passage from the public documentation.",
): knowledge.SearchKnowledgeResult {
  return {
    chunks: [
      {
        content,
        product: "Pubky",
        component: "docs",
        source_url: null,
        status: "current",
        version: null,
        score: 1,
      },
    ],
    truncated: false,
  };
}
