import type { WriterEpoch } from "./engine/publish/writer-epoch.js";

export function writerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): {
  writerEpoch: WriterEpoch;
  nexusUrl: string;
} {
  const writerEpoch = env.JEB_WRITER_EPOCH ?? "v0";
  if (writerEpoch !== "v0" && writerEpoch !== "v1") throw new Error("JEB_WRITER_EPOCH must be v0 or v1");
  const nexusUrl = env.JEB_NEXUS_URL?.trim() || "https://nexus.staging.pubky.app";
  return { writerEpoch, nexusUrl };
}
