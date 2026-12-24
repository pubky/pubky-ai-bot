import { execFileSync } from "node:child_process";
import type { TestProject } from "vitest/node";
import {
  assertSuiteDatabaseIdle,
  createWorkerDatabases,
  ensureSuiteDatabase,
  lockSuiteDatabase,
  postgresUnreachableError,
  pinSuiteDatabaseEnv,
} from "./helpers/suite-database.js";

// The Vitest config bundles suite-database.ts before workspaces exist.
// Keep Jeb imports in global setup, after the workspace build.
async function migrateSuiteDatabase(url: string): Promise<void> {
  const { Store } = await import("../apps/jeb/src/db.js");
  const store = new Store(url);
  try {
    await store.migrate();
  } catch (e) {
    throw postgresUnreachableError(url, e);
  } finally {
    await store.close();
  }
}

export default async function globalSetup(project: TestProject): Promise<() => Promise<void>> {
  // Direct Vitest runs bypass the root build. Test consumers against the same
  // compiled workspace entry as the packaged applications.
  if (process.env.VITEST_USE_BUILT_WORKSPACES !== "1") {
    execFileSync("npm", ["run", "build:workspaces"], { stdio: "inherit" });
  }
  const url = pinSuiteDatabaseEnv();
  process.env.JEB_BOT_PK ??= "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y";
  const unlock = await lockSuiteDatabase(url);
  try {
    await ensureSuiteDatabase(url);
    await migrateSuiteDatabase(url);
    await assertSuiteDatabaseIdle(url);
    const dropCopies = await createWorkerDatabases(project.vitest.config.maxWorkers);
    return async () => {
      try {
        await dropCopies();
      } finally {
        await unlock();
      }
    };
  } catch (e) {
    await unlock();
    throw e;
  }
}
