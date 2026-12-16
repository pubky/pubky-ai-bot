// No root tsconfig, aliases, project references or Vitest transforms.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePubchiConfigV1, type PubchiConfigV1 } from "@pubky/pubchi-schemas";

const entry = fileURLToPath(import.meta.resolve("@pubky/pubchi-schemas"));
assert.equal(realpathSync(entry), realpathSync("packages/pubchi-schemas/dist/index.js"));

const fixture = readFileSync("packages/pubchi-schemas/fixtures/valid/config__app-cross-repo.json", "utf8");
const parsed = parsePubchiConfigV1(JSON.parse(fixture));
if (!parsed.ok) throw new Error(parsed.code);
const config: PubchiConfigV1 = parsed.value;
assert.equal(config.schema, "pubchi-config");
assert.equal(config.version, 1);
console.log("Standalone consumer loaded the compiled schemas and parsed the App fixture");
