import { buildUri, decodeObject } from "pubky-social-specs";
import { storageHttpStatus } from "@pubky/bot-kit/storage-error";
import { isAuthError } from "../security/auth-error.js";
import { fetchJson } from "@pubky/bot-kit/http";
import type { Transport } from "./homeserver.js";

export type WriterEpoch = "v0" | "v1";
type EpochStorage = Pick<Transport, "botPk" | "getBytes" | "getJson">;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only a storage HTTP response can establish absence. A failed name lookup cannot. */
export function isStorageNotFound(error: unknown): boolean {
  return storageHttpStatus(error) === 404;
}

const PROFILE = "/pub/social/v1/profile.json";
const FLAG = "/priv/social/v1/_migrated.json";
// The completion flag format and transform revision of pubky-social-migrator 1.0.0-rc.2.
const TRANSFORM_REV = 4;

/** An unavailable guard defers all writes. It is not a failed attempt at publishing a particular row. */
export class WriterEpochUnavailable extends Error {
  constructor(
    cause: unknown,
    readonly sessionAuthRequired = isAuthError(cause),
  ) {
    super(cause instanceof Error ? cause.message : "Could not verify the writer epoch", { cause });
    this.name = "WriterEpochUnavailable";
  }

  static from(cause: unknown): WriterEpochUnavailable {
    return cause instanceof WriterEpochUnavailable ? cause : new WriterEpochUnavailable(cause);
  }
}

export async function getWriterEpoch(t: Transport): Promise<WriterEpoch> {
  // Legacy injected test transports model only the v0 tree.
  try {
    return t.writerEpoch ? await t.writerEpoch() : "v0";
  } catch (error) {
    throw WriterEpochUnavailable.from(error);
  }
}

export async function resolveWriterEpoch(
  transport: EpochStorage,
  expected: WriterEpoch,
  nexusUrl: string,
): Promise<WriterEpoch> {
  try {
    return await verifyWriterEpoch(transport, expected, nexusUrl);
  } catch (error) {
    throw WriterEpochUnavailable.from(error);
  }
}

async function verifyWriterEpoch(
  transport: EpochStorage,
  expected: WriterEpoch,
  nexusUrl: string,
): Promise<WriterEpoch> {
  let profilePresent = true;
  try {
    const body = transport.getBytes
      ? await transport.getBytes(PROFILE)
      : new TextEncoder().encode(JSON.stringify(await transport.getJson(PROFILE)));
    decodeObject(buildUri(transport.botPk, "user"), body, "user");
  } catch (error) {
    if (!isStorageNotFound(error)) throw error;
    profilePresent = false;
  }
  if (profilePresent !== (expected === "v1")) throw new Error("Writer epoch disagrees with the public v1 profile");

  if (expected === "v1") {
    const flag = await transport.getJson(FLAG);
    if (
      !record(flag) ||
      flag.transform_rev !== TRANSFORM_REV ||
      !Number.isSafeInteger(flag.migrated_at) ||
      Number(flag.migrated_at) <= 0 ||
      !Array.isArray(flag.migrated) ||
      !record(flag.skipped)
    ) {
      throw new Error("Missing or incompatible v1 migration completion flag");
    }
  }
  const url = new URL(`/v1/user/${transport.botPk}`, nexusUrl);
  const { status, body } = await fetchJson(url, 8_000);
  // A first-time publisher may not have an indexed profile at all.
  if (status === 404 && expected === "v0" && !profilePresent) return expected;
  if (
    status !== 200 ||
    !record(body) ||
    !record(body.details) ||
    body.details.id !== transport.botPk ||
    body.details.epoch !== expected ||
    body.details.deleted === true
  ) {
    // Nexus HTTP errors cannot be resolved by renewing a homeserver session.
    throw new WriterEpochUnavailable(
      new Error(`Nexus has not confirmed the configured writer epoch (${expected}, HTTP ${status})`),
      false,
    );
  }
  return expected;
}
