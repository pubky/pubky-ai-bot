const MAX_BYTES = 1_000_000;

/** Bound both our JSON reads and the SDK's reads, including provider error bodies. */
export function capResponseBody(res: Response): Response {
  if (!res.body) return res;
  if (Number(res.headers.get("content-length")) > MAX_BYTES) {
    void res.body.cancel().catch(() => undefined);
    // Keep the status for SDK fallback decisions while rejecting any body read.
    const rejected = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("response too large"));
      },
    });
    return new Response(rejected, res);
  }
  // Fetch decompresses before we read. Count actual bytes even when the header
  // is absent or understates the size. A transform error cancels the source.
  let total = 0;
  const body = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > MAX_BYTES) throw new Error("response too large");
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, res);
}

export async function fetchJson(
  url: URL,
  timeoutMs: number,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  return fetchJsonWith(url, timeoutMs, { method: "GET", headers: extraHeaders }, signal);
}

export async function postJson(
  url: URL,
  timeoutMs: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  return fetchJsonWith(url, timeoutMs, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
}

async function fetchJsonWith(
  url: URL,
  timeoutMs: number,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    // F-04: never follow redirects — the configured-host SSRF guarantee would
    // otherwise hold only for the first hop.
    const res = await fetch(url, { ...init, signal: ac.signal, redirect: "error" });
    const text = await capResponseBody(res).text();
    if (!text) return { status: res.status, body: null, headers: res.headers };
    try {
      return { status: res.status, body: JSON.parse(text) as unknown, headers: res.headers };
    } catch {
      return { status: res.status, body: { error: "NON_JSON", message: "non-json response" }, headers: res.headers };
    }
  } finally {
    clearTimeout(t);
    signal?.removeEventListener("abort", onAbort);
  }
}
