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
    delete process.env.JEB_MODEL_LOCAL_ONLY;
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
  vi.stubEnv("JEB_MODEL_LOCAL_ONLY", "1");
  vi.stubEnv("JEB_EMBED_DTYPE", dtype);
  try {
    const embedder = mod.localEmbedder({ cacheDir });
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
    vi.unstubAllEnvs();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
