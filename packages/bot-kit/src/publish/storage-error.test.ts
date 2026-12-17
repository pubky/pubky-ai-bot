import { afterEach, expect, it, vi } from "vitest";
import { isDirNotFound } from "./homeserver.js";
import { isStorageNotFound, resolveWriterEpoch } from "./writer-epoch.js";

afterEach(() => vi.unstubAllGlobals());

const botPk = "y".repeat(52);
const nexus = "http://localhost:16661";
const sdkError = (name: string, statusCode: number) =>
  Object.assign(new Error("404 Not Found - Directory Not Found"), {
    name,
    data: name === "RequestError" ? { reason: "Http", statusCode } : { statusCode },
  });

it.each([
  ["CredentialRefreshError", 404, false],
  ["CredentialRefreshError", 410, false],
  ["CredentialRefreshError", 401, true],
  ["CredentialRefreshError", 403, true],
  ["CredentialRefreshError", 503, false],
  ["RequestError", 410, false],
  ["RequestError", 503, false],
  ["PkarrError", 404, false],
] as const)("pauses the writer on %s %i before trusting the v0 index", async (name, code, reauth) => {
  const error = sdkError(name, code);
  const getJson = async () => {
    throw error;
  };
  const index = vi.fn<typeof fetch>(async () => Response.json({ details: { id: botPk, epoch: "v0" } }));
  vi.stubGlobal("fetch", index);
  await expect(resolveWriterEpoch({ botPk, getJson }, "v0", nexus)).rejects.toMatchObject({
    name: "WriterEpochUnavailable",
    sessionAuthRequired: reauth,
  });
  expect(index).not.toHaveBeenCalled();
  expect(isStorageNotFound(error)).toBe(false);
  expect(isDirNotFound(error)).toBe(false);
});

it("keeps storage 404s distinct from lookup and refresh failures", () => {
  expect(isStorageNotFound(sdkError("RequestError", 404))).toBe(true);
  expect(isStorageNotFound({ status: 404 })).toBe(true);
  expect(isStorageNotFound({ name: "RequestError", data: { reason: "Connection", statusCode: 404 } })).toBe(false);
  expect(isStorageNotFound({ name: "CredentialRefreshError", status: 404 })).toBe(false);
});
