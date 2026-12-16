// Run on stdin from the packaged service's working directory, on the disposable testnet only.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client, Keypair, Pubky, PublicKey } from "@synonymdev/pubky";
import { SessionTransport } from "./dist/bot-kit/publish/homeserver.js";
import { classifyAuthFailure, isNotRegistered } from "./dist/bot-kit/security/auth-error.js";
import { createPublicHomeserverReader } from "./dist/pubchi/homeserver-read.js";

const timeout = setTimeout(() => {
  console.error("Timed out testing the packaged Pubky SDK");
  process.exit(1);
}, 45_000);
const keypair = Keypair.random();
const botPk = keypair.publicKey.z32();
let indexReads = 0;
let relayReads = 0;
let relayStatus = 404;
const fixture = createServer((req, res) => {
  if (req.url === "/v1/user/" + botPk) {
    indexReads++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ details: { id: botPk, epoch: "v0" } }));
    return;
  }
  // No credentials are forwarded. Give the SDK a real HTTP Response, including its URL.
  const isRelay = new URL(req.url, "http://localhost").pathname === "/" + botPk;
  if (isRelay) relayReads++;
  const status = isRelay ? relayStatus : Number(req.url.slice("/status/".length));
  res.writeHead(status);
  res.end("Service not found");
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const origin = "http://127.0.0.1:" + fixture.address().port;
const originalFetch = globalThis.fetch;

try {
  // Use fresh clients to avoid cached negative lookups. Relay errors must never trigger signup.
  for (const status of [404, 429, 503]) {
    relayStatus = status;
    const before = relayReads;
    const client = new Client({ pkarr: { relays: [origin + "/"], requestTimeout: 2000 } });
    const signer = Pubky.withClient(client).signer(keypair);
    await assert.rejects(signer.signin("pubky-ai-bot"), (error) => {
      assert.equal(isNotRegistered(error, botPk), status === 404);
      if (status === 404) assert.equal(classifyAuthFailure(error, botPk), "missing_pkarr");
      else assert.equal(error.name, "PkarrError");
      return true;
    });
    assert.ok(relayReads > before, "SDK did not query the local relay");
  }

  const sdk = Pubky.testnet();
  const signer = sdk.signer(keypair);
  await signer.signup(PublicKey.from("8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo"));
  const session = await signer.signin("pubky-ai-bot");
  const transport = new SessionTransport(botPk, session, sdk, signer, { writerEpoch: "v0", nexusUrl: origin });
  // A real storage 404 for this new account permits v0, but a grant endpoint's 404 must block writes.
  assert.equal(await transport.writerEpoch(), "v0");
  assert.equal(indexReads, 1);
  const profile = "/pub/social/v1/profile.json";
  for (const statusCode of [401, 403, 404, 410, 503]) {
    const renew = statusCode === 401 || statusCode === 403;
    const before = indexReads;
    globalThis.fetch = (input, init) => {
      const path = new URL(input.url ?? input).pathname;
      if (path.endsWith(profile)) return originalFetch(origin + "/status/401");
      if (path.endsWith("/auth/grant/session")) return originalFetch(origin + "/status/" + statusCode);
      return originalFetch(input, init);
    };
    await assert.rejects(transport.writerEpoch(), (error) => {
      assert.equal(error.name, "WriterEpochUnavailable");
      assert.equal(error.sessionAuthRequired, renew);
      assert.equal(error.cause.name, "CredentialRefreshError");
      assert.equal(error.cause.data.statusCode, statusCode);
      return true;
    });
    assert.equal(indexReads, before);
    globalThis.fetch = originalFetch;
    if (renew) await transport.reauth();
    assert.equal(await transport.writerEpoch(), "v0");
    assert.equal(indexReads, before + 1);
  }

  const reader = createPublicHomeserverReader({ publicStorage: sdk.publicStorage });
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
  clearTimeout(timeout);
}
