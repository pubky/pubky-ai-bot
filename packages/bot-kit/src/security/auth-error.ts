type Failure = {
  name?: string;
  status?: unknown;
  data?: { reason?: unknown; statusCode?: unknown };
};

function fields(error: unknown): Failure {
  return error && typeof error === "object" ? (error as Failure) : {};
}

// Only unstructured errors from older transports may rely on human-readable text.
function isLegacy(error: Failure): boolean {
  return (!error.name || error.name === "Error") && error.status === undefined && error.data === undefined;
}

export function isAuthError(error: unknown): boolean {
  const failure = fields(error);
  const status = failure.data?.statusCode ?? failure.status;
  if (status !== undefined) return status === 401 || status === 403 || status === "401" || status === "403";
  if (!isLegacy(failure)) return false;
  return /\b401\b|\b403\b|unauthorized|forbidden|unauthenticated|session expired|invalid session|not authenticated/i.test(
    String(error),
  );
}

function isMissingOwnPkarrRecord(error: unknown, botPk: string): boolean {
  if (!botPk || !(error instanceof Error)) return false;
  const failure = fields(error);
  if (failure.status !== undefined) return false;
  // SDK 0.20 has no dedicated reason for this validation failure. Match the entire
  // message so an unrelated lookup or a key containing "econn" cannot change the decision.
  if (failure.name === "RequestError") {
    return (
      failure.data?.reason === "InvalidRequest" &&
      failure.data.statusCode === undefined &&
      error.message === `Request failed: Invalid request/URI: could not resolve homeserver for ${botPk}`
    );
  }
  // Earlier SDKs name the missing HTTPS endpoint in the error text.
  return (
    (failure.name === "PkarrError" || isLegacy(failure)) &&
    failure.data === undefined &&
    error.message ===
      `Pkarr operation failed: Pkarr record is malformed or missing required data: No HTTPS endpoints found in PKARR record for \`_pubky.${botPk}\``
  );
}

export type AuthFailureReason = "missing_pkarr" | "not_registered" | "transient" | "unknown";

export function classifyAuthFailure(error: unknown, botPk?: string): AuthFailureReason {
  if (botPk && isMissingOwnPkarrRecord(error, botPk)) return "missing_pkarr";
  const failure = fields(error);
  const reason = failure.data?.reason;
  const status = failure.data?.statusCode ?? failure.status;
  if (
    reason === "Timeout" ||
    reason === "Connection" ||
    status === 429 ||
    (typeof status === "number" && status >= 500 && status < 600)
  )
    return "transient";

  // A missing grant endpoint (HTTP 404) does not prove that the account is missing.
  if (!isLegacy(failure)) return "unknown";
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|econn|enotfound|network|\b(429|5\d\d)\b/i.test(message)) return "transient";
  if (
    /^(?:user (?:is )?not registered|not registered|unknown user|no such user|signup required|unregistered)$/i.test(
      message.trim(),
    )
  )
    return "not_registered";
  return "unknown";
}

export function isNotRegistered(error: unknown, botPk?: string): boolean {
  const reason = classifyAuthFailure(error, botPk);
  return reason === "missing_pkarr" || reason === "not_registered";
}

export class PublisherAuthError extends Error {
  readonly code = "failed_auth";
  constructor(message: string) {
    super(message);
    this.name = "PublisherAuthError";
  }
}
