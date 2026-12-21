import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importSpecs } from "../tests/helpers/import-specs.js";

// Kit's logger starts at "info". Only Jeb's log module applies JEB_LOG_LEVEL, and these
// scripts reach Kit through knowledge modules that never load it.
it.each(["warm-embeddings.ts", "ingest-samples.ts", "eval-retrieval.ts"])("%s applies JEB_LOG_LEVEL", (name) => {
  const file = `scripts/${name}`;
  expect(importSpecs(file, readFileSync(file, "utf8"))).toContain("../apps/jeb/src/log.js");
});
