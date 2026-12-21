import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Extractor = (text: string, opts: { pooling: "mean"; normalize: boolean }) => Promise<{ data: number[] }>;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function loadModule(pipeline: ReturnType<typeof vi.fn>) {
  vi.resetModules();
  vi.doMock("@huggingface/transformers", () => ({
    env: { backends: { onnx: { wasm: {} } } },
    pipeline,
  }));
  return import("./embed.js");
}

describe("local embedding teardown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("disposes a loaded extractor once", async () => {
    const dispose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const extractor: Extractor & { dispose: () => Promise<void> } = Object.assign(
      async () => ({ data: Array.from({ length: 384 }, () => 0) }),
      { dispose },
    );
    const pipeline = vi.fn<() => Promise<Extractor>>().mockResolvedValue(extractor);
    const mod = await loadModule(pipeline);

    await mod.localEmbedder().embed(["ready"]);
    await Promise.all([mod.disposeLocalEmbeddings(), mod.disposeLocalEmbeddings()]);

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("awaits an in-flight load before disposing its extractor", async () => {
    const loaded = deferred<Extractor & { dispose: () => Promise<void> }>();
    const dispose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const extractor: Extractor & { dispose: () => Promise<void> } = Object.assign(
      async () => ({ data: Array.from({ length: 384 }, () => 0) }),
      { dispose },
    );
    const pipeline = vi.fn<() => Promise<Extractor>>().mockReturnValue(loaded.promise);
    const mod = await loadModule(pipeline);

    const embedding = mod.localEmbedder().embed(["in flight"]);
    await vi.waitFor(() => expect(pipeline).toHaveBeenCalledOnce());
    const teardown = mod.disposeLocalEmbeddings();
    expect(dispose).not.toHaveBeenCalled();

    loaded.resolve(extractor);
    await Promise.all([embedding, teardown]);

    expect(dispose).toHaveBeenCalledOnce();
  });

  it("tolerates a rejected load without hiding teardown completion", async () => {
    const pipeline = vi.fn<() => Promise<Extractor>>().mockRejectedValue(new Error("model unavailable"));
    const mod = await loadModule(pipeline);

    await expect(mod.localEmbedder().embed(["reject"])).rejects.toThrow("model unavailable");
    await expect(mod.disposeLocalEmbeddings()).resolves.toBeUndefined();
  });

  it("does not start a fresh load until teardown completes", async () => {
    const disposal = deferred<void>();
    const firstDispose = vi.fn<() => Promise<void>>().mockImplementation(() => disposal.promise);
    const extractor = (dispose: () => Promise<void>): Extractor & { dispose: () => Promise<void> } =>
      Object.assign(async () => ({ data: Array.from({ length: 384 }, () => 0) }), { dispose });
    const first = extractor(firstDispose);
    const second = extractor(vi.fn().mockResolvedValue(undefined));
    const pipeline = vi.fn<() => Promise<Extractor>>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const mod = await loadModule(pipeline);

    await mod.localEmbedder().embed(["initial"]);
    const teardown = mod.disposeLocalEmbeddings();
    await vi.waitFor(() => expect(firstDispose).toHaveBeenCalledOnce());

    const loadingAfterDispose = mod.localEmbedder().embed(["after teardown"]);
    await Promise.resolve();
    expect(pipeline).toHaveBeenCalledOnce();

    disposal.resolve();
    await Promise.all([teardown, loadingAfterDispose]);
    expect(pipeline).toHaveBeenCalledTimes(2);
  });
});

it.each([
  ["q8", "model_quantized.onnx"],
  ["q4", "model_q4.onnx"],
  ["fp16", "model_fp16.onnx"],
  ["fp32", "model.onnx"],
])("requires a complete offline cache for %s before loading the extractor", async (dtype, file) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "jeb-embed-"));
  const model = join(cacheDir, "Xenova", "bge-small-en-v1.5");
  const pipeline = vi
    .fn<() => Promise<Extractor>>()
    .mockResolvedValue(async () => ({ data: Array.from({ length: 384 }, () => 0) }));
  const mod = await loadModule(pipeline);
  try {
    const embedder = mod.localEmbedder({ cacheDir, localFilesOnly: true, dtype });
    mkdirSync(join(model, "onnx"), { recursive: true });
    const files = ["config.json", "tokenizer.json", "tokenizer_config.json", join("onnx", file)];
    for (const name of files) writeFileSync(join(model, name), "data");
    for (const name of files) {
      const path = join(model, name);
      rmSync(path);
      await expect(embedder.embed(["probe"])).rejects.toThrow("embedding model missing");
      writeFileSync(path, "");
      await expect(embedder.embed(["probe"])).rejects.toThrow("embedding model missing");
      writeFileSync(path, "data");
    }
    expect(pipeline).not.toHaveBeenCalled();
    await expect(embedder.embed(["ready"])).resolves.toHaveLength(1);
    expect(pipeline).toHaveBeenCalledOnce();
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

describe("openai-compatible embeddings", () => {
  const vector = (seed: number) => Array.from({ length: 384 }, () => seed);
  const item = (index: number | undefined, seed: number) => ({ index, embedding: vector(seed) });

  async function embedWith(reply: (inputs: string[]) => unknown, texts: string[]) {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(init?.body as string) as { input: string[] };
      return Response.json({ data: reply(input) });
    });
    vi.stubGlobal("fetch", fetcher);
    const { openaiCompatibleEmbedder } = await import("./embed.js");
    const embedder = openaiCompatibleEmbedder({ model: "m", apiKey: "k", baseUrl: "https://embed.test/v1" });
    try {
      return { vectors: await embedder.embed(texts), fetcher };
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("places each vector by its response index, not by its position", async () => {
    const { vectors, fetcher } = await embedWith(() => [item(2, 2), item(0, 0), item(1, 1)], ["a", "b", "c"]);
    expect(vectors.map((v) => v[0])).toEqual([0, 1, 2]);
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("falls back to position when no item carries an index", async () => {
    const { vectors } = await embedWith(() => [item(undefined, 7), item(undefined, 8)], ["a", "b"]);
    expect(vectors.map((v) => v[0])).toEqual([7, 8]);
  });

  it.each([
    ["a missing vector", () => [item(0, 0)], /embedding count mismatch/],
    ["an extra vector", () => [item(0, 0), item(1, 1), item(2, 2)], /embedding count mismatch/],
    ["a repeated index", () => [item(0, 0), item(0, 1)], /embedding index/],
    ["an index out of range", () => [item(0, 0), item(2, 1)], /embedding index/],
    ["a missing index", () => [item(0, 0), item(undefined, 1)], /embedding index/],
    ["a fractional index", () => [item(0, 0), item(0.5, 1)], /embedding index/],
  ])("rejects a response with %s", async (_name, reply, error) => {
    await expect(embedWith(reply, ["a", "b"])).rejects.toThrow(error);
  });

  const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

  it.each([
    ["the request", () => Promise.reject(timeout())],
    [
      "the response body",
      async () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.error(timeout()),
          }),
        ),
    ],
  ])("reports a timed out embedding call without abort wording when %s times out", async (_name, respond) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(respond));
    const { HTTP_EMBED_TIMEOUT_MS, openaiCompatibleEmbedder } = await import("./embed.js");
    const embedder = openaiCompatibleEmbedder({ model: "m", apiKey: "k", baseUrl: "https://embed.test/v1" });
    try {
      // The answer loop reads an abort-like error as its own deadline and skips the knowledge retry.
      const error = await embedder.embed(["a"]).catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(`embed http timed out after ${HTTP_EMBED_TIMEOUT_MS} ms`);
      expect(error.name).not.toMatch(/^(AbortError|TimeoutError)$/);
      expect(error.message).not.toMatch(/abort/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("splits a large document into bounded requests and keeps the order", async () => {
    const texts = Array.from({ length: 130 }, (_, i) => String(i));
    const { vectors, fetcher } = await embedWith(
      (inputs) => inputs.map((text, index) => item(index, Number(text))).reverse(),
      texts,
    );
    expect(fetcher.mock.calls.length).toBeGreaterThan(1);
    expect(vectors.map((v) => v[0])).toEqual(texts.map(Number));
  });
});
