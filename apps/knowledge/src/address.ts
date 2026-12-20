import { isIP } from "node:net";
import { KnowledgeStartupError } from "./startup-error.js";

export function knowledgeAddressFromEnv() {
  const bind = process.env.JEB_KNOWLEDGE_BIND?.trim() || "127.0.0.1";
  if (bind.toLowerCase() !== "localhost" && (!isIP(bind) || bind.includes("%")))
    throw new KnowledgeStartupError("invalid_bind");
  const port = Number(process.env.JEB_KNOWLEDGE_PORT?.trim() || "8091");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new KnowledgeStartupError("invalid_port");
  return { bind, port };
}

export function knowledgeProbeOrigin(): string {
  const { bind, port } = knowledgeAddressFromEnv();
  const host = isIP(bind) === 6 ? `[${bind}]` : bind;
  const url = new URL(`http://${host}:${port}`);
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (url.hostname === "[::]") url.hostname = "[::1]";
  return url.origin;
}
