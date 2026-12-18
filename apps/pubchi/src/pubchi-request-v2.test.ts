import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Keypair } from "@synonymdev/pubky";
import {
  bodySha256,
  canonicalJson,
  parseRequestObjectV1,
  parseRequestObjectV2,
  signRequestObjectV1,
  signRequestObjectV2,
  verifySignedRequestObjectV2,
} from "@pubky/pubchi-schemas";

describe("Pubchi request protocol v2", () => {
  const now = 1_700_000_000;
  const seed = new Uint8Array(32).fill(7);
  const asker = Keypair.fromSecret(seed).publicKey.z32();
  const bot = Keypair.fromSecret(new Uint8Array(32).fill(9)).publicKey.z32();
  const common = {
    audience: "https://pubchi.example",
    asker,
    bot,
    key_generation: 1,
    purpose: "ask" as const,
    body_sha256: bodySha256({ question: "hello" }),
    issued_at: now,
    expires_at: now + 600,
    nonce: "ab".repeat(32),
  };

  it("rejects cross-version parsing in both directions", () => {
    const v2 = signRequestObjectV2({ schema: "pubchi-request-object-v2", version: 2, ...common }, seed);
    expect(parseRequestObjectV2(v2).ok).toBe(true);
    expect(parseRequestObjectV1(v2).ok).toBe(false);

    const v1 = signRequestObjectV1(
      {
        schema: "pubchi-request-object",
        version: 1,
        asker,
        bot,
        purpose: "ask",
        body_sha256: common.body_sha256,
        issued_at: now,
        expires_at: now + 600,
        nonce: "cd".repeat(32),
      },
      seed,
    );
    expect(parseRequestObjectV1(v1).ok).toBe(true);
    expect(parseRequestObjectV2(v1).ok).toBe(false);
  });

  it("retains context at the Unicode code-point boundary", () => {
    const request = signRequestObjectV2(
      { schema: "pubchi-request-object-v2", version: 2, ...common, context: { about: "☕".repeat(1500) } },
      seed,
    );
    expect(parseRequestObjectV2(request).ok).toBe(true);
  });

  it("ships executable canonical vectors and stated negative reasons", async () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL("../../../packages/pubchi-schemas/fixtures/request-v2-vectors.json", import.meta.url),
        "utf8",
      ),
    ) as {
      vectors: Array<{
        name: string;
        object: Record<string, unknown>;
        canonical_hex: string;
        signature_hex: string;
        expect: "ok" | "schema" | "signature";
      }>;
    };
    expect(fixture.vectors).toHaveLength(7);
    for (const vector of fixture.vectors) {
      expect(vector.object.signature, vector.name).toBe(vector.signature_hex);
    }

    const malformed = fixture.vectors.filter((vector) => vector.expect === "schema");
    expect(malformed).toHaveLength(3);
    for (const vector of malformed) {
      const parse = vector.name.includes("parsed as v1") ? parseRequestObjectV1 : parseRequestObjectV2;
      expect(parse(vector.object).ok, vector.name).toBe(false);
    }

    const signed = fixture.vectors.filter((vector) => vector.expect !== "schema");
    for (const vector of signed) {
      expect(Buffer.from(canonicalJson(vector.object)).toString("hex"), vector.name).toBe(vector.canonical_hex);
      expect(parseRequestObjectV2(vector.object).ok, vector.name).toBe(true);
      const verified = await verifySignedRequestObjectV2({
        request: vector.object,
        body: { question: "hello" },
        now,
        nonces: { consume: async () => true },
        consumeNonce: false,
      });
      expect(verified, vector.name).toMatchObject(
        vector.expect === "ok" ? { ok: true } : { ok: false, code: "SIGNATURE_INVALID" },
      );
    }

    const valid = signed.filter((vector) => vector.expect === "ok");
    expect(valid).toHaveLength(3);
    const delegateSeed = new Uint8Array(32).fill(8);
    for (const vector of valid) {
      const request = parseRequestObjectV2(vector.object);
      if (!request.ok) throw new Error(`Invalid fixture: ${vector.name}`);
      const { signature, ...unsigned } = request.value;
      expect(unsigned.audience, vector.name).toBe(common.audience);
      const signingSeed = unsigned.signer ? delegateSeed : seed;
      expect(signRequestObjectV2(unsigned, signingSeed).signature, vector.name).toBe(signature);
    }
  });
});
