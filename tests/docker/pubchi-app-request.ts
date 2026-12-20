// The client image compiles these imports against the real Pubky App checkout.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Keypair, Pubky, PublicKey } from "@synonymdev/pubky";
import { generateDeviceKey } from "@/libs/pubchi/device-key";
import { parsePubchiAnswerV1 } from "@/libs/pubchi/schemas/answer";
import { parseConversation } from "@/libs/pubchi/schemas/ask-body";
import { bodySha256 } from "@/libs/pubchi/schemas/canonical";
import { delegationPath, signDeviceDelegationV1 } from "@/libs/pubchi/schemas/delegation";
import { PATHS, ownerBindingPath } from "@/libs/pubchi/schemas/paths";
import { signRequestObjectV2 } from "@/libs/pubchi/schemas/request";

async function main() {
  const nodePin = readFileSync("/probe/node-version", "utf8").trim();
  assert.equal(process.platform, "linux");
  assert.equal(process.versions.node, nodePin);
  const health = await fetch("http://127.0.0.1:3015/healthz");
  const ready = await health.json();
  assert.equal(health.status, 200);
  assert.equal(ready.role, "pubchi");
  assert.equal(ready.mode, "runtime");
  for (const name of ["ok", "config", "database", "migrations"]) assert.equal(ready[name], true);

  const signer = Pubky.testnet().signer(Keypair.random());
  const owner = signer.publicKey.z32();
  const bot = Keypair.random().publicKey.z32();
  const testnetHomeserver = PublicKey.from("8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo");
  await signer.signup(testnetHomeserver);
  const session = await signer.signin("node-smoke.test");
  const device = await generateDeviceKey();
  const now = Math.floor(Date.now() / 1000);
  const delegation = await signDeviceDelegationV1(
    {
      schema: "pubchi-device-delegation",
      version: 1,
      owner,
      bot,
      signer: device.signer,
      purposes: ["ask"],
      created_at: now,
      expires_at: now + 1800,
    },
    device.key,
  );
  await session.storage.putJson(PATHS.bot, {
    schema: "pubchi-bot",
    version: 1,
    owner,
    bot,
    display_name: "Smoke",
    key_generation: 1,
    created_at: now,
    backup_confirmed_at: null,
    homeserver_account: null,
  });
  await session.storage.putJson(ownerBindingPath(bot), {
    schema: "pubchi-owner-binding",
    version: 1,
    owner,
    bot,
    status: "active",
    key_generation: 1,
    created_at: now,
    updated_at: now,
  });
  const config = JSON.parse(readFileSync("/probe/config.json", "utf8"));
  await session.storage.putJson(PATHS.config, { ...config, owner, bot, updated_at: now });
  await session.storage.putJson(delegationPath(device.signer), delegation);

  // This owner has no posts. This exercises an authenticated, typed result without a model or index.
  const target = { kind: "post", uri: `pubky://${owner}/pub/social/v1/posts/0035NV17R994G` };
  const history = parseConversation({
    turns: [
      { role: "user", text: "What is Pubky?" },
      { role: "assistant", text: "A public-key protocol.", basis: "corpus-v2" },
    ],
  });
  assert.ok(history.ok, JSON.stringify(history));
  assert.equal(history.value.turns[1].basis, "corpus-v2");

  for (const conversation of [undefined, history.value]) {
    const body = { question: "Suggest tags for this post", target, ...(conversation ? { conversation } : {}) };
    const request = await signRequestObjectV2(
      {
        schema: "pubchi-request-object-v2",
        version: 2,
        audience: "https://pubchi.test",
        asker: owner,
        bot,
        signer: device.signer,
        key_generation: 1,
        purpose: "ask",
        issued_at: now,
        expires_at: now + 600,
        nonce: randomBytes(32).toString("hex"),
        body_sha256: await bodySha256(body),
      },
      device.key,
    );
    const post = (submitted = body) =>
      fetch("http://127.0.0.1:3015/v1/query", {
        method: "POST",
        headers: { Origin: "https://app.test", "Content-Type": "application/json" },
        body: JSON.stringify({ body: submitted, request }),
      });
    if (conversation) {
      // The ignored prior label is still signed. A mismatch must leave the original nonce usable.
      const changed = structuredClone(conversation);
      changed.turns[1].basis = "corpus-v3";
      const tampered = await post({ ...body, conversation: changed });
      assert.equal(tampered.status, 400);
      assert.equal((await tampered.json()).error, "BODY_HASH_MISMATCH");
    }
    const response = await post();
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    assert.equal(response.headers.get("access-control-allow-origin"), "https://app.test");
    const parsed = parsePubchiAnswerV1(answer);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    assert.equal(parsed.value.basis, "graph");
    assert.equal(parsed.value.target?.uri, target.uri);
    assert.equal(parsed.value.target?.snapshot_sha256, null);
    assert.deepEqual(parsed.value.tag_suggestions, []);

    const replay = await post();
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, "NONCE_REPLAY");
  }
  console.log(
    `Linux ${process.arch}, Node ${nodePin}: readiness OK, App-signed queries with and without prior corpus-v2 HTTP 200, tampered basis and replay HTTP 400`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
