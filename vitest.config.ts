import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import { pinSuiteDatabaseEnv } from "./tests/helpers/suite-database.ts";

const suiteDatabaseUrl = pinSuiteDatabaseEnv();

export default defineConfig({
  test: {
    environment: "node",
    exclude: ["**/._*", "**/node_modules/**", "**/dist/**", "dist-contract/**", "**/dist-migrate/**"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Every worker has its own databases, see docs/test-database.md.
    maxWorkers: Math.min(4, availableParallelism()),
    sequence: { concurrent: false },
    globalSetup: ["./tests/global-setup.ts"],
    setupFiles: ["./tests/setup-suite-database.ts"],
    env: {
      DATABASE_URL: suiteDatabaseUrl,
      JEB_BOT_PK: "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y",
      ...(process.env.JEB_EVAL_DATABASE_URL ? { JEB_EVAL_DATABASE_URL: process.env.JEB_EVAL_DATABASE_URL } : {}),
    },
  },
});
