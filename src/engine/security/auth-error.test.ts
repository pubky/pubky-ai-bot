import { PublicKey } from "@synonymdev/pubky";
import { describe, expect, it } from "vitest";
import { classifyAuthFailure, isAuthError, isNotRegistered } from "./auth-error.js";

const sdkError = (message: string, data: object, name = "RequestError") =>
  Object.assign(new Error(message), { name, data });

describe("SDK sign-in failures", () => {
  it.each(["econnn", "timeoutn", "networkd", "enotfoundy"])(
    "recognizes the missing record even when the key starts with %s",
    (prefix) => {
      const key = PublicKey.from(prefix.padEnd(52, "y")).z32();
      const error = sdkError(`Request failed: Invalid request/URI: could not resolve homeserver for ${key}`, {
        reason: "InvalidRequest",
      });
      expect(classifyAuthFailure(error, key)).toBe("missing_pkarr");
      expect(isNotRegistered(error, key)).toBe(true);
      expect(isNotRegistered(error, "y".repeat(52))).toBe(false);
    },
  );

  it.each([
    ["RequestError", { reason: "Http", statusCode: 429 }, "transient"],
    ["RequestError", { reason: "Http", statusCode: 503 }, "transient"],
    ["RequestError", { reason: "Connection" }, "transient"],
    ["RequestError", { reason: "Timeout" }, "transient"],
    ["CredentialRefreshError", { statusCode: 503 }, "transient"],
    ["CredentialRefreshError", { statusCode: 404 }, "unknown"],
    ["RequestError", { reason: "Http", statusCode: 404 }, "unknown"],
    ["RequestError", { reason: "InvalidRequest" }, "unknown"],
    ["PkarrError", {}, "unknown"],
  ] as const)("never spends an invitation based on the message of %s %j", (name, data, reason) => {
    const error = sdkError("404 Not Found - unauthorized", data, name);
    expect(isNotRegistered(error, "y".repeat(52))).toBe(false);
    expect(classifyAuthFailure(error)).toBe(reason);
    expect(isAuthError(error)).toBe(false);
  });

  it("accepts only an exact missing endpoint for this key on older SDKs", () => {
    const key = PublicKey.from("timeoutn".padEnd(52, "y")).z32();
    const message = `Pkarr operation failed: Pkarr record is malformed or missing required data: No HTTPS endpoints found in PKARR record for \`_pubky.${key}\``;
    const missing = (text: string) => Object.assign(new Error(text), { name: "PkarrError" });
    expect(isNotRegistered(missing(message), key)).toBe(true);
    expect(isNotRegistered(missing(message + " - timeout"), key)).toBe(false);
    expect(isNotRegistered(missing(message.replace(key, key + ".other")), key)).toBe(false);
    expect(isNotRegistered(Object.assign(missing(message), { status: 503 }), key)).toBe(false);
  });

  it("requires an explicit missing account, even on legacy transports", () => {
    expect(isNotRegistered(new Error("404 not found"))).toBe(false);
    expect(isNotRegistered(new Error("user is not registered"))).toBe(true);
  });
});
