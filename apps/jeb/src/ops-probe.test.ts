import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  buildRoutingCheck,
  C6_DRAFT_DEADLINE_MS,
  DEFAULT_PROBE_CASES,
  evaluateProbeCase,
  extractErrorCode,
  fetchHealthRouting,
  probeApiOrigin,
  resolveKeyGeneration,
  selectProbeCases,
} from "../../../scripts/ops/pubchi-probe.js";

describe("probe API origin", () => {
  it("uses a canonical HTTPS origin for signing, requests and output", () => {
    expect(probeApiOrigin("https://PUBCHI.example:443/")).toBe("https://pubchi.example");
    expect(probeApiOrigin("https://pubchi.example:8443")).toBe("https://pubchi.example:8443");
  });

  it("rejects malformed or credential-bearing URLs with a fixed message", () => {
    for (const raw of [
      "https://user:test@pubchi.example",
      "https://user@pubchi.example",
      "https://pubchi.example?token=private",
      "https://pubchi.example/#private",
      "https://pubchi.example/path",
      "https://pubchi.example/..",
      "https://",
      "http://localhost",
    ]) {
      expect(() => probeApiOrigin(raw)).toThrow(/^PROBE_API must be an HTTPS origin without credentials$/);
    }
  });
});

describe("probe post targets", () => {
  const uri = "pubky://fgp3fnesafwnp3eb9hq6xfb8p3i8cqnh5awyjsoe6uqas3pautzy/pub/social/v1/posts/0035NV17R994G";
  const legacy = uri.replace("social/v1", "pubky.app");

  it.each([
    ["c5-tags", "PROBE_C5_URI"],
    ["image-only", "PROBE_IMAGE_ONLY_URI"],
    ["image-only-thread", "PROBE_IMAGE_ONLY_URI"],
  ])("validates the selected %s target even when skips are allowed", (id, name) => {
    for (const invalid of [legacy, `${uri}/0035NV17R994G.json`, `${uri}?draft`]) {
      expect(() => selectProbeCases([id], { [name]: invalid, PROBE_ALLOW_SKIP: "1" })).toThrow(name);
    }
    expect(selectProbeCases([id], {})).toMatchObject([{ id, spec: { requires: name } }]);
  });

  it("uses the Social v1 URI and ignores invalid targets for unselected cases", () => {
    const [tags] = selectProbeCases(["c5-tags"], { PROBE_C5_URI: uri, PROBE_IMAGE_ONLY_URI: legacy });
    expect(tags.spec.body.target).toEqual({ kind: "post", uri });
    const [image] = selectProbeCases(["image-only-thread"], { PROBE_C5_URI: legacy, PROBE_IMAGE_ONLY_URI: uri });
    expect(image.spec.body.question).toBe(`Summarize this thread ${uri}`);
  });
});

describe("scripts/ops/pubchi-probe evaluation helpers", () => {
  it("defaults to the full acceptance case set", () => {
    expect([...DEFAULT_PROBE_CASES]).toEqual([
      "normal-ask",
      "c5-tags",
      "c6-draft",
      "web",
      "rank-users",
      "image-only-thread",
    ]);
  });

  it("reads top-level string error codes and legacy nested codes", () => {
    expect(extractErrorCode({ error: "UPSTREAM_UNAVAILABLE" })).toBe("UPSTREAM_UNAVAILABLE");
    expect(extractErrorCode({ error: { code: "RATE_LIMITED" } })).toBe("RATE_LIMITED");
    expect(extractErrorCode({ code: "SCHEMA_INVALID" })).toBe("SCHEMA_INVALID");
    expect(extractErrorCode({ summary: "ok" })).toBeNull();
  });

  it("reads key_generation from bot.json with safe fallback to 1", () => {
    expect(resolveKeyGeneration({ bot: "a".repeat(52), key_generation: 3 })).toBe(3);
    expect(resolveKeyGeneration({ bot: "a".repeat(52), key_generation: 0 })).toBe(1);
    expect(resolveKeyGeneration({ bot: "a".repeat(52) })).toBe(1);
    expect(resolveKeyGeneration(null)).toBe(1);
  });

  it("parses tag_suggestions as a top-level array and enforces c5-tags semantics", () => {
    const pass = evaluateProbeCase("c5-tags", 200, 1200, {
      run_id: "r1",
      summary: "Suggested tags.",
      section: "tag_suggestions",
      tag_suggestions: [{ label: "pubky" }, { label: "bitcoin" }],
    });
    expect(pass.pass).toBe(true);
    expect(pass.tag_count).toBe(2);

    const legacyWrongShape = evaluateProbeCase("c5-tags", 200, 1200, {
      run_id: "r2",
      summary: "Empty.",
      section: "tag_suggestions",
      tag_suggestions: { items: [{ label: "pubky" }] },
    });
    expect(legacyWrongShape.pass).toBe(false);
    expect(legacyWrongShape.tag_count).toBeNull();
  });

  it("fails normal-ask on HTTP 200 without knowledge citations", () => {
    const missing = evaluateProbeCase("normal-ask", 200, 800, {
      run_id: "r3",
      summary: "Pubky is a protocol.",
      citations: [],
    });
    expect(missing.pass).toBe(false);

    const present = evaluateProbeCase("normal-ask", 200, 800, {
      run_id: "r4",
      summary: "Pubky is a decentralized protocol.",
      citations: [{ kind: "knowledge", title: "Pubky", url: "https://pubky.org" }],
    });
    expect(present.pass).toBe(true);
    expect(present.citations_count).toBe(1);
  });

  it("enforces c6-draft kind, content, 30s latency ceiling, and fail-closed routing evidence", () => {
    const validDraftPayload = {
      run_id: "r5",
      summary: "Draft ready.",
      section: "draft_post",
      draft_post: { kind: "short", content: "Hello Pubky." },
    };

    const verifiedRouting = {
      fallbackDelta: 0,
      primaryDelta: 1,
      totalAnsweredDelta: 1,
      lastAnsweredRole: "primary",
      lastAnsweredModel: "kimi-k3.1-pro",
      primaryModel: "kimi-k3.1-pro",
    };

    const ok = evaluateProbeCase("c6-draft", 200, 5000, validDraftPayload, verifiedRouting);
    expect(ok.pass).toBe(true);
    expect(ok.inconclusive).toBeUndefined();
    expect(ok.routing_status).toBe("verified");
    expect(ok.draft_kind).toBe("short");
    expect(ok.draft_chars).toBe(12);

    // Missing routing evidence must fail closed as inconclusive (never a green pass).
    const missingRouting = evaluateProbeCase("c6-draft", 200, 5000, validDraftPayload);
    expect(missingRouting.pass).toBe(false);
    expect(missingRouting.inconclusive).toBe(true);
    expect(missingRouting.routing_status).toBe("inconclusive");
    expect(missingRouting.failure_reason).toMatch(/inconclusive/i);

    // Process-wide ambiguity (0 answers on sampled replica or >1 concurrent answers) is inconclusive.
    const zeroDelta = evaluateProbeCase("c6-draft", 200, 5000, validDraftPayload, {
      ...verifiedRouting,
      primaryDelta: 0,
      totalAnsweredDelta: 0,
    });
    expect(zeroDelta.pass).toBe(false);
    expect(zeroDelta.inconclusive).toBe(true);
    expect(zeroDelta.routing_status).toBe("inconclusive");

    const concurrentTraffic = evaluateProbeCase("c6-draft", 200, 5000, validDraftPayload, {
      ...verifiedRouting,
      primaryDelta: 2,
      totalAnsweredDelta: 2,
    });
    expect(concurrentTraffic.pass).toBe(false);
    expect(concurrentTraffic.inconclusive).toBe(true);
    expect(concurrentTraffic.routing_status).toBe("inconclusive");

    const regressedCounter = evaluateProbeCase("c6-draft", 200, 5000, validDraftPayload, {
      ...verifiedRouting,
      primaryDelta: -1,
      totalAnsweredDelta: -1,
    });
    expect(regressedCounter.pass).toBe(false);
    expect(regressedCounter.inconclusive).toBe(true);
    expect(regressedCounter.routing_status).toBe("inconclusive");

    const slow = evaluateProbeCase("c6-draft", 200, C6_DRAFT_DEADLINE_MS, validDraftPayload, verifiedRouting);
    expect(slow.pass).toBe(false);
    expect(slow.failure_reason).toMatch(/exceeded/);

    const fallbackUsed = evaluateProbeCase(
      "c6-draft",
      200,
      5000,
      {
        run_id: "r6b",
        summary: "Draft ready.",
        section: "draft_post",
        draft_post: { kind: "short", content: "Fallback draft." },
      },
      {
        fallbackDelta: 1,
        primaryDelta: 0,
        totalAnsweredDelta: 1,
        lastAnsweredRole: "fallback",
        lastAnsweredModel: "kimi-k3",
        primaryModel: "kimi-k3.1-pro",
      },
    );
    expect(fallbackUsed.pass).toBe(false);
    expect(fallbackUsed.inconclusive).toBeUndefined();
    expect(fallbackUsed.routing_status).toBe("fallback_used");
    expect(fallbackUsed.failure_reason).toMatch(/primaryOnly/);

    // Mixed primary + fallback concurrent traffic must report inconclusive (never definite fallback or green pass).
    for (const lastRole of ["primary", "fallback"] as const) {
      const mixedTraffic = evaluateProbeCase("c6-draft", 200, 5000, validDraftPayload, {
        fallbackDelta: 1,
        primaryDelta: 1,
        totalAnsweredDelta: 2,
        lastAnsweredRole: lastRole,
        lastAnsweredModel: lastRole === "primary" ? "kimi-k3.1-pro" : "kimi-k3",
        primaryModel: "kimi-k3.1-pro",
      });
      expect(mixedTraffic.pass, `mixed lastRole=${lastRole}`).toBe(false);
      expect(mixedTraffic.inconclusive, `mixed lastRole=${lastRole}`).toBe(true);
      expect(mixedTraffic.routing_status, `mixed lastRole=${lastRole}`).toBe("inconclusive");
      expect(mixedTraffic.failure_reason).toMatch(/inconclusive/i);
    }
  });

  it("fetchHealthRouting + buildRoutingCheck fail closed when /healthz routing fields are absent", async () => {
    let body: unknown = {
      ok: true,
      model_routing: {
        primary: "kimi-k3.1-pro",
        fallback: "kimi-k3",
        fallbackCount: 0,
        lastAnsweredRole: "primary",
        lastAnsweredModel: "kimi-k3.1-pro",
        answeredByModel: { "kimi-k3.1-pro": 3 },
      },
    };
    let status = 200;
    const server = createServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      const before = await fetchHealthRouting(base);
      expect(before).not.toBeNull();
      body = {
        ok: true,
        model_routing: {
          primary: "kimi-k3.1-pro",
          fallback: "kimi-k3",
          fallbackCount: 0,
          lastAnsweredRole: "primary",
          lastAnsweredModel: "kimi-k3.1-pro",
          answeredByModel: { "kimi-k3.1-pro": 4 },
        },
      };
      const after = await fetchHealthRouting(base);
      const check = buildRoutingCheck(before, after);
      expect(check).toMatchObject({
        fallbackDelta: 0,
        primaryDelta: 1,
        totalAnsweredDelta: 1,
        lastAnsweredRole: "primary",
      });

      // Missing answeredByModel -> null snapshot -> undefined routingCheck -> inconclusive.
      body = { ok: true, model_routing: { primary: "kimi-k3.1-pro", fallbackCount: 0 } };
      expect(await fetchHealthRouting(base)).toBeNull();
      expect(buildRoutingCheck(before, null)).toBeUndefined();

      status = 503;
      expect(await fetchHealthRouting(base)).toBeNull();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("validates web (rejecting graph sources-only responses), rank-users, and non-200 error capture", () => {
    const webOk = evaluateProbeCase("web", 200, 2000, {
      run_id: "r7",
      summary: "Recent ETF flows.",
      basis: "web",
      citations: [{ kind: "web", title: "News", url: "https://example.com" }],
    });
    expect(webOk.pass).toBe(true);

    const webGraphOnly = evaluateProbeCase("web", 200, 2000, {
      run_id: "r8",
      summary: "Graph only response.",
      basis: "graph",
      citations: [],
      sources: ["pubky://9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y/pub/pubky.app/posts/ABC1234567890"],
    });
    expect(webGraphOnly.pass).toBe(false);

    const rankErr = evaluateProbeCase("rank-users", 503, 500, {
      error: "UPSTREAM_UNAVAILABLE",
    });
    expect(rankErr.pass).toBe(false);
    expect(rankErr.error_code).toBe("UPSTREAM_UNAVAILABLE");
  });
});
