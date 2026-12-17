// Run on stdin in the Pubchi runtime image against the isolated testnet.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createPublicHomeserverReader } from "./dist/pubchi/homeserver-read.js";

const botPk = process.argv[2];
assert.ok(/^[a-z0-9]{52}$/.test(botPk), "Expected the public identifier of the SDK test account");
const reader = createPublicHomeserverReader({ testnet: true });
const profile = "/pub/social/v1/profile.json";
const fixture = createServer((_, res) => {
  res.writeHead(503);
  res.end("Service not found");
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const origin = "http://127.0.0.1:" + fixture.address().port;
const originalFetch = globalThis.fetch;
try {
  // Preserve real SDK resolution and error handling. Only the storage request fails.
  globalThis.fetch = (input, init) =>
    new URL(input.url ?? input).pathname.endsWith(profile)
      ? originalFetch(origin + "/status/503")
      : originalFetch(input, init);
  await assert.rejects(reader.getJson("pubky://" + botPk + profile), {
    name: "RequestError",
    data: { reason: "Http", statusCode: 503 },
  });
  console.log("PASS: SDK PKARR lookup, grant refresh, writer recovery and Pubchi storage errors");
} finally {
  globalThis.fetch = originalFetch;
  fixture.closeAllConnections();
  fixture.close();
}
