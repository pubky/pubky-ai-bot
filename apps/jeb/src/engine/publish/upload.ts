import { buildFile, parseUri } from "pubky-social-specs";
import type { WriterEpoch } from "./writer-epoch.js";
import type { Transport } from "./homeserver.js";
import { PubkySpecsBuilder } from "pubky-app-specs";

export type ImageContentType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export interface FileUploadPlan {
  blobPath: string;
  blobUrl: string;
  filePath: string;
  fileUrl: string;
  fileJson: Record<string, unknown>;
  bytes: Uint8Array;
  contentType: ImageContentType;
}

export function jsonRecord(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? Number(v) : v))) as Record<
    string,
    unknown
  >;
}

export function detectImageContentType(bytes: Uint8Array): ImageContentType {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  throw new Error("file must be PNG, JPEG, WebP, or GIF (detected from magic bytes)");
}

/** True when the bytes carry a recognized binary image magic header. */
export function isKnownImageType(bytes: Uint8Array): boolean {
  try {
    detectImageContentType(bytes);
    return true;
  } catch {
    return false;
  }
}

export type AssertOutboundClean = (text: string, opts?: { env?: NodeJS.ProcessEnv }) => void;

/**
 * Secret scan for raw bytes about to be PUT under the bot key. Binary media
 * (recognized image types) is exempt — documented in the hardening report.
 * Text and unknown content types are utf8-decoded and run through the
 * outbound gate, so `--attach .env` or a log export containing a key is
 * refused rather than published. Rule ids only; bytes are never printed.
 *
 * The outbound gate itself stays with the consumer (Jeb composes prompt-echo
 * + scrubber); pass `assertOutboundClean` in.
 */
export function assertUploadBytesClean(
  bytes: Uint8Array,
  assertOutboundClean: AssertOutboundClean,
  opts?: { env?: NodeJS.ProcessEnv },
): void {
  if (isKnownImageType(bytes)) return;
  assertOutboundClean(Buffer.from(bytes).toString("utf8"), opts);
}

export function assertUploadSize(bytes: Uint8Array, maxBytes: number, label: string): void {
  if (bytes.length === 0) throw new Error(`${label} file is empty`);
  if (bytes.length > maxBytes) {
    throw new Error(`${label} exceeds ${maxBytes} bytes (got ${bytes.length})`);
  }
}

/**
 * Specs-only blob/file plan: createBlob → blob URI, createFile(src=blob URI) → file URI.
 * Network PUT order (caller): putBytes(blob path, blob.data) then putJson(file path, file JSON).
 */
export function planFileUpload(
  botPk: string,
  bytes: Uint8Array,
  filename: string,
  opts: { maxBytes: number; label: string },
): FileUploadPlan {
  assertUploadSize(bytes, opts.maxBytes, opts.label);
  const contentType = detectImageContentType(bytes);
  const specs = new PubkySpecsBuilder(botPk);
  const blobResult = specs.createBlob(bytes);
  const fileResult = specs.createFile(filename, blobResult.meta.url, contentType, bytes.length);
  return {
    blobPath: blobResult.meta.path,
    blobUrl: blobResult.meta.url,
    filePath: fileResult.meta.path,
    fileUrl: fileResult.meta.url,
    fileJson: jsonRecord(fileResult.file.toJson()),
    bytes: blobResult.blob.data,
    contentType,
  };
}

/** v0 stores a blob plus its metadata; v1 stores the original bytes at a single content-addressed path. */
export interface MediaUpload {
  bytesPath: string;
  fileUrl: string;
  bytes: Uint8Array;
  metadata?: { path: string; json: Record<string, unknown> };
}

export function planMediaUpload(
  epoch: WriterEpoch,
  botPk: string,
  bytes: Uint8Array,
  filename: string,
  opts: { maxBytes: number; label: string },
): MediaUpload {
  if (epoch === "v0") {
    const legacy = planFileUpload(botPk, bytes, filename, opts);
    return {
      bytesPath: legacy.blobPath,
      fileUrl: legacy.fileUrl,
      bytes: legacy.bytes,
      metadata: { path: legacy.filePath, json: legacy.fileJson },
    };
  }
  assertUploadSize(bytes, opts.maxBytes, opts.label);
  const file = buildFile(botPk, { bytes, type: detectImageContentType(bytes) });
  return { bytesPath: file.path, fileUrl: file.url, bytes };
}

export function ownMediaReference(raw: string, botPk: string): string {
  const uri = raw.trim();
  const legacyPrefix = `pubky://${botPk}/pub/pubky.app/files/`;
  if (uri.startsWith(legacyPrefix) && /^[0-9A-HJKMNP-TV-Z]{13}$/.test(uri.slice(legacyPrefix.length))) return uri;
  try {
    const parsed = parseUri(uri);
    if (parsed.owner === botPk && parsed.kind === "file" && parsed.root === "public") return uri;
  } catch {
    /* Fall through to the operator-facing error. */
  }
  throw new Error("Expected a public file URI under the bot key");
}

/** `beforePut` runs before each write, so a pause after the bytes still stops their v0 metadata. */
export async function putMedia(
  transport: Transport,
  media: MediaUpload,
  beforePut?: () => Promise<void>,
): Promise<void> {
  await beforePut?.();
  await transport.putBytes(media.bytesPath, media.bytes);
  if (!media.metadata) return;
  await beforePut?.();
  await transport.putJson(media.metadata.path, media.metadata.json);
}

export function describeMedia(botPk: string, media: MediaUpload): string {
  return (
    [
      ...(media.metadata ? [`blob path: ${media.bytesPath}`, `blob uri: pubky://${botPk}${media.bytesPath}`] : []),
      `file path: ${media.metadata?.path ?? media.bytesPath}`,
      `file uri: ${media.fileUrl}`,
    ].join("\n") + "\n"
  );
}
