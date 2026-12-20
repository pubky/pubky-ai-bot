// Run on stdin from the final image without network access.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { log } from "@pubky/bot-kit/log";

const [, , role, config, ...migrations] = process.argv;
assert.ok(role === "pubchi" || role === "pubchi-migrate");
const runtime = role === "pubchi";
const entry = runtime ? "dist/pubchi-main.js" : "dist/pubchi-migrate.js";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
assert.equal(pkg.name, "@pubky/pubchi");
assert.deepEqual(readdirSync("node_modules/@pubky").sort(), runtime ? ["bot-kit", "pubchi-schemas"] : ["bot-kit"]);
assert.equal(pkg.main, entry);
assert.equal(pkg.scripts.start, "node " + entry);
assert.ok(existsSync(entry), `Missing ${entry}`);
const kit = "packages/bot-kit/dist";
assert.equal(typeof log.info, "function");
for (const path of [
  "src",
  "apps",
  "dist/pubchi",
  "personas",
  "sources.yaml",
  "dist/main.js",
  "dist/jeb-main.js",
  "dist/engine",
  "dist/bot-kit",
  "packages/bot-kit/src",
  `${kit}/security/keys.js`,
  `${kit}/queue/ingest-store.js`,
  `${kit}/answer`,
  `${kit}/publish`,
  `${kit}/knowledge/embed.js`,
  `${kit}/knowledge/ingest.js`,
  `${kit}/knowledge/store.js`,
  "node_modules/yaml",
  "node_modules/@huggingface/transformers",
  "node_modules/onnxruntime-node",
  "node_modules/sharp",
  "dist/config.js",
  "dist/db.js",
  "dist/signing-key.js",
  "dist/keys.js",
  "dist/ingest.js",
  "dist/reason.js",
  "packages/pubchi-schemas/dist/.tsbuildinfo",
  "dist/publish.js",
  "dist/infrastructure/database/migrations",
  runtime ? "dist/pubchi-migrate.js" : "dist/pubchi-main.js",
]) {
  assert.ok(!existsSync(path), `Unexpected ${path} in ${role} image`);
}
assert.equal(existsSync(`${kit}/scout/schema.golden.json`), runtime);
if (runtime) {
  const { parsePubchiConfigV1 } = await import("@pubky/pubchi-schemas");
  const result = parsePubchiConfigV1(JSON.parse(config));
  if (!result.ok) throw new Error(result.code);
  const { loadGoldenScoutGraph } = await import("@pubky/bot-kit/scout/schema-model");
  assert.ok(loadGoldenScoutGraph().nodes.length > 0);
  assert.deepEqual(readdirSync(`${kit}/knowledge`).sort(), ["bounded-body.js", "remote-client.js"]);
} else {
  assert.deepEqual(readdirSync(kit), ["log.js"]);
  for (const path of [
    "packages/pubchi-schemas",
    "node_modules/@types/json-schema",
    "node_modules/@ai-sdk/openai",
    "node_modules/@prometheus-io/client",
    "node_modules/pubky-app-specs",
    "node_modules/@synonymdev/pubky",
    "node_modules/bip39",
    "node_modules/pubky-social-specs",
    "node_modules/zod",
  ]) {
    assert.ok(!existsSync(path), `Unexpected ${path} in migrator`);
  }
}
assert.equal(existsSync("dist/process.js"), runtime);
assert.equal(existsSync("node_modules/ai"), runtime);
assert.deepEqual(readdirSync("dist/infrastructure/database/pubchi-migrations").sort(), migrations.sort());

function expectRejected(args, env, message) {
  const child = spawnSync(process.execPath, [entry, ...args], {
    env: { ...process.env, DATABASE_URL: "postgres://test@127.0.0.1:1/pubchi", ...env },
    timeout: 10_000,
    encoding: "utf8",
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 1, `Expected ${role} to reject ${args.join(" ")}`);
  assert.ok(child.stderr.includes(message), `Expected ${role} error containing ${message}`);
}
expectRejected(["--role", "all"], {}, `Unexpected arguments for ${role}`);
for (const name of ["PUBKY_BOT_SECRET_KEY_HEX", "PUBKY_BOT_SECRET_KEY_FILE", "PUBKY_BOT_MNEMONIC"]) {
  expectRejected(["--role", role], { [name]: "forbidden" }, `forbids ${name}`);
}
console.log(`PASS: ${role} image contents, keyless startup and role isolation`);
