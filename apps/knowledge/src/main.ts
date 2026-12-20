import { log } from "@pubky/bot-kit/log";
import { SHUTDOWN_GRACE_MS } from "@pubky/bot-kit/shutdown";
import { knowledgeConfigFromEnv, startKnowledge } from "./service.js";
import { KnowledgeStartupError } from "./startup-error.js";

log.level = process.env.JEB_LOG_LEVEL ?? "info";

async function main(): Promise<void> {
  const config = knowledgeConfigFromEnv();
  const service = await startKnowledge(config);
  let stopping = false;
  function shutdown(): void {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
    void service.close().then(
      () => process.exit(0),
      () => {
        log.error("Knowledge shutdown failed");
        process.exit(1);
      },
    );
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  log.info({ role: "knowledge", port: config.port }, "started");
}

// Driver errors can include credentials or the connection string.
await main().catch((error: unknown) => {
  const reason = error instanceof KnowledgeStartupError ? error.reason : "unexpected";
  log.error({ reason }, "Knowledge startup failed");
  process.exitCode = 1;
});
