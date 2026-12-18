// No root tsconfig, aliases, project references or Vitest transforms.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { log, nlqResult, type NlqResult } from "@pubky/bot-kit";
import { isLoopbackHost } from "@pubky/bot-kit/brain";
import { log as kitLog } from "@pubky/bot-kit/log";
import { nlqResult as makeResult } from "@pubky/bot-kit/nlq";
import { parsePubchiConfigV1, type PubchiConfigV1 } from "@pubky/pubchi-schemas";

for (const [spec, target] of Object.entries({
  "@pubky/pubchi-schemas": "pubchi-schemas/dist/index.js",
  "@pubky/bot-kit": "bot-kit/dist/index.js",
  "@pubky/bot-kit/brain": "bot-kit/dist/brain/index.js",
  "@pubky/bot-kit/log": "bot-kit/dist/log.js",
  "@pubky/bot-kit/nlq": "bot-kit/dist/nlq/index.js",
})) {
  const entry = fileURLToPath(import.meta.resolve(spec));
  assert.equal(realpathSync(entry), realpathSync(`packages/${target}`));
}
for (const spec of ["@pubky/bot-kit/src/log.ts", "@pubky/bot-kit/dist/log.js"]) {
  assert.throws(() => import.meta.resolve(spec), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
}

assert.equal(log, kitLog);
assert.equal(nlqResult, makeResult);
assert.equal(isLoopbackHost("127.0.0.1"), true);
const result: NlqResult = makeResult({ intent: "ignore", outcome: "ignored", reason: "self" });
assert.deepEqual(result.planned, []);
console.log("Standalone consumer loaded the compiled Bot Kit root and subpaths");

const fixture = readFileSync("packages/pubchi-schemas/fixtures/valid/config__app-cross-repo.json", "utf8");
const parsed = parsePubchiConfigV1(JSON.parse(fixture));
if (!parsed.ok) throw new Error(parsed.code);
const config: PubchiConfigV1 = parsed.value;
assert.equal(config.schema, "pubchi-config");
assert.equal(config.version, 1);
console.log("Standalone consumer loaded the compiled schemas and parsed the App fixture");
