/** An SDK grant refresh has its own HTTP status, unrelated to the requested resource. */
export function storageHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  if ("name" in error && error.name === "RequestError") {
    const data = "data" in error ? error.data : undefined;
    if (
      data &&
      typeof data === "object" &&
      "reason" in data &&
      data.reason === "Http" &&
      "statusCode" in data &&
      typeof data.statusCode === "number"
    )
      return data.statusCode;
    return undefined;
  }
  // Direct HTTP responses and transport adapters carry a top-level status.
  if (("name" in error && error.name !== "Error") || "data" in error) return undefined;
  return "status" in error && typeof error.status === "number" ? error.status : undefined;
}
