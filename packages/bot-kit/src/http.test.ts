import { afterEach, expect, it, vi } from "vitest";
import { createGuardedBrainFetch, createOpenAICompatibleBrain } from "./brain/openai-compatible.js";
import { fetchJson, postJson } from "./http.js";

const url = new URL("https://api.moonshot.ai/v1/chat/completions");
const json = JSON.stringify("é".repeat(499_999));
const bytes = new TextEncoder().encode(json);

afterEach(() => vi.unstubAllGlobals());

it("accepts exactly one million bytes including a UTF-8 character split across chunks", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 2));
      controller.enqueue(bytes.subarray(2));
      controller.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(stream));
  const result = await fetchJson(url, 1_000);
  expect(result.body).toBe(JSON.parse(json));
});

it("rejects an oversized Content-Length without waiting for the response body", async () => {
  const cancel = vi.fn<() => void>();
  const body = new ReadableStream<Uint8Array>(
    {
      cancel,
      pull() {
        throw new Error("unexpected body read");
      },
    },
    { highWaterMark: 0 },
  );
  vi.stubGlobal("fetch", async () => new Response(body, { headers: { "content-length": "1000001" } }));
  await expect(fetchJson(url, 1_000)).rejects.toThrow("response too large");
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(["post", "model"])("limits %s replies by actual bytes and cancels excess downloads", async (kind) => {
  const cancel = vi.fn<() => void>();
  let count = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (count === 0) controller.enqueue(bytes);
      else if (count < 10) controller.enqueue(new Uint8Array([32]));
      else controller.close();
      count++;
    },
    cancel,
  });
  const fetchImpl = async () =>
    new Response(stream, kind === "model" ? { status: 503, headers: { "content-length": "10" } } : {});
  vi.stubGlobal("fetch", fetchImpl);
  const result =
    kind === "post" ? postJson(url, 1_000, {}) : createGuardedBrainFetch({ fetchImpl })(url).then((r) => r.text());
  await expect(result.then(() => undefined)).rejects.toThrow("response too large");
  expect(cancel).toHaveBeenCalledOnce();
  expect(count).toBeLessThan(10);
});

it("preserves model response status, retry headers and error payload", async () => {
  const guarded = createGuardedBrainFetch({
    fetchImpl: async () => Response.json({ error: "busy" }, { status: 429, headers: { "retry-after": "30" } }),
  });
  const res = await guarded(url);
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).toBe("30");
  expect(await res.json()).toEqual({ error: "busy" });
});

it.each([401, 429, 500])("keeps status %i visible to model fallback on an oversized declared body", async (status) => {
  const brain = createOpenAICompatibleBrain({
    model: "test",
    apiKey: "test",
    baseUrl: "http://127.0.0.1:9/v1",
    fetchImpl: async () => new Response("ignored", { status, headers: { "content-length": "1000001" } }),
  });
  await expect(
    brain.generate({
      messages: [{ role: "user", content: "test" }],
      temperature: 1,
      abortSignal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ statusCode: status });
});
