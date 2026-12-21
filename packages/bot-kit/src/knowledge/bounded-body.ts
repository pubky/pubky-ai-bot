export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`http source too large (> ${maxBytes} bytes)`);
  }
}

/** Reads at most `maxBytes` of a body and reports whether more followed. */
export async function readResponseBodyPrefix(
  res: Response,
  maxBytes: number,
): Promise<{ buf: Buffer; truncated: boolean }> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { buf: buf.subarray(0, maxBytes), truncated: buf.byteLength > maxBytes };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        truncated = true;
        break;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return { buf: Buffer.concat(chunks), truncated };
}

/** Read a fetch Response body with a hard byte cap, before buffering the whole payload. */

export async function readResponseBodyCapped(res: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const cl = res.headers.get("content-length");
  if (cl) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) {
      if (res.body) await res.body.cancel().catch(() => undefined);
      throw new BodyTooLargeError(maxBytes);
    }
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new BodyTooLargeError(maxBytes);
    return buf;
  }
  const reader = res.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
