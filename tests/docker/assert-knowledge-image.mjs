// docker run --rm -i --network none --entrypoint node IMAGE --input-type=module < tests/docker/assert-knowledge-image.mjs
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { disposeLocalEmbeddings, localEmbedder } from "@pubky/bot-kit/knowledge/embed";
import { embeddingRuntime } from "./apps/knowledge/dist/embedding.js";
import { knowledgeConfigFromEnv } from "./apps/knowledge/dist/service.js";

assert.equal(process.cwd(), "/app");
assert.notEqual(process.getuid(), 0);
assert.ok(existsSync("apps/knowledge/dist/main.js"));
assert.deepEqual(readdirSync("apps"), ["knowledge"]);
assert.deepEqual(readdirSync("packages"), ["bot-kit"]);
assert.deepEqual(readdirSync("node_modules/@pubky").sort(), ["bot-kit", "knowledge"]);
for (const path of [
  "src",
  "dist",
  "personas",
  "sources.yaml",
  "apps/knowledge/src",
  "packages/bot-kit/src",
  "packages/bot-kit/dist/brain",
  "packages/bot-kit/dist/knowledge/ingest.js",
  "packages/bot-kit/dist/security/keys.js",
  "node_modules/@synonymdev/pubky",
  "node_modules/bip39",
  "node_modules/ai",
]) {
  assert.ok(!existsSync(path), `Unexpected ${path} in knowledge image`);
}

process.env.DATABASE_URL = "postgres://test@127.0.0.1:1/test";
process.env.JEB_KNOWLEDGE_PRIVATE_HOST = "knowledge.internal";
process.env.PUBCHI_KNOWLEDGE_TOKEN = "x".repeat(32);
const config = knowledgeConfigFromEnv();
assert.equal(config.port, 8091);
assert.equal(config.bind, "0.0.0.0");
for (const name of ["PUBKY_BOT_SECRET_KEY_HEX", "PUBKY_BOT_MNEMONIC", "PUBKY_BOT_SECRET_KEY_FILE"]) {
  for (const value of ["", "forbidden"]) {
    process.env[name] = value;
    assert.throws(() => knowledgeConfigFromEnv(), /key material/);
  }
  delete process.env[name];
}

assert.equal(process.env.JEB_MODEL_LOCAL_ONLY, "1");
try {
  const runtime = embeddingRuntime(process.env);
  assert.equal(runtime.localFilesOnly, true);
  const embedder = localEmbedder(runtime);
  assert.equal(embedder.dim, 384);
  const vectors = await embedder.embed(["Pubky homeserver configuration", "Baking sourdough bread"]);
  assert.equal(vectors.length, 2);
  for (const vector of vectors) {
    assert.equal(vector.length, embedder.dim);
    assert.ok(vector.every(Number.isFinite));
    assert.ok(Math.abs(Math.hypot(...vector) - 1) < 0.001, "Expected a normalized vector");
  }
  const distance = Math.hypot(...vectors[0].map((value, i) => value - vectors[1][i]));
  assert.ok(distance > 0.01, "Distinct inputs should produce distinct vectors");
} finally {
  await disposeLocalEmbeddings();
}
console.log("PASS: knowledge workspace, keyless startup, isolated dependencies and offline embeddings");
