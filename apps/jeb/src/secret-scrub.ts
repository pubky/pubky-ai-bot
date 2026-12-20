import { registerScrubEnvironment } from "@pubky/bot-kit/security/secret-scrub";
registerScrubEnvironment(process.env);
export * from "@pubky/bot-kit/security/secret-scrub";
