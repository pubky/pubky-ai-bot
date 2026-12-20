import { log } from "@pubky/bot-kit/log";
export * from "@pubky/bot-kit/log";

log.level = process.env.JEB_LOG_LEVEL ?? "info";
