import { assertOutboundClean } from "./outbound-gate.js";
import { assertUploadBytesClean as engineAssertUploadBytesClean } from "./engine/publish/upload.js";

export {
  MAX_ATTACHMENT_BYTES,
  detectImageContentType,
  isKnownImageType,
  assertUploadSize,
  planFileUpload,
  planMediaUpload,
  describeMedia,
  ownMediaReference,
  putMedia,
  type MediaUpload,
  jsonRecord,
  type ImageContentType,
  type FileUploadPlan,
  type AssertOutboundClean,
} from "./engine/publish/upload.js";

export function assertUploadBytesClean(bytes: Uint8Array, opts?: { env?: NodeJS.ProcessEnv }): void {
  engineAssertUploadBytesClean(bytes, assertOutboundClean, opts);
}
