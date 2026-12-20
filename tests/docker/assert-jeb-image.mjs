// Run with bash tests/docker/check-jeb-image.sh IMAGE from the same revision.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadGoldenScoutGraph } from "@pubky/bot-kit/scout/schema-model";
import { DRILL_SWITCHES } from "./dist/scripts/killswitch-drill.js";

assert.equal(process.cwd(), "/app");
assert.notEqual(process.getuid(), 0);
assert.equal(realpathSync("dist/main.js"), fileURLToPath(import.meta.resolve("@pubky/jeb/runtime")));
assert.deepEqual(readdirSync("node_modules/@pubky").sort(), ["bot-kit", "jeb"]);
assert.ok(DRILL_SWITCHES.includes("global"));
assert.ok(loadGoldenScoutGraph().nodes.length > 0);
const expected = process.argv.slice(2).sort();
assert.ok(expected.length, "Provide the migration names from the source checkout");
const migrations = readdirSync("apps/jeb/dist/infrastructure/database/migrations", { withFileTypes: true })
  .filter((file) => file.isFile() && file.name.endsWith(".sql"))
  .map((file) => file.name)
  .sort();
assert.deepEqual(migrations, expected, "Packaged Jeb SQL migrations differ from source");
assert.ok(readdirSync(".cache/jeb-models").length > 0);
assert.ok(readdirSync("personas").length > 0);
assert.ok(existsSync("sources.yaml"));
for (const path of [
  "apps/knowledge",
  "apps/pubchi",
  "packages/pubchi-schemas",
  "apps/jeb/src",
  "packages/bot-kit/src",
  "src",
]) {
  assert.ok(!existsSync(path), `Unexpected ${path} in Jeb image`);
}

for (const role of ["pubchi", "pubchi-migrate"]) {
  const child = spawnSync(process.execPath, ["dist/main.js", "--role", role], { encoding: "utf8", timeout: 10_000 });
  if (child.error) throw child.error;
  assert.equal(child.status, 1);
  assert.match(child.stderr, /Use the dedicated Pubchi entry point/);
}
console.log("PASS: Jeb workspace, operator command, drill, assets and role isolation");
