import { execFileSync } from "node:child_process";
import {
  assertSuiteDatabaseIdle,
  ensureSuiteDatabase,
  migrateSuiteDatabase,
  pinSuiteDatabaseEnv,
  truncateOwnedTables,
} from "./helpers/suite-database.js";

export default async function globalSetup(): Promise<() => Promise<void>> {
  // Direct Vitest runs bypass the root build. Test consumers against the same
  // compiled workspace entry as the packaged applications.
  execFileSync("npm", ["run", "build:workspaces"], { stdio: "inherit" });
  const url = pinSuiteDatabaseEnv();
  process.env.JEB_BOT_PK ??= "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y";
  await ensureSuiteDatabase(url);
  await migrateSuiteDatabase(url);
  await assertSuiteDatabaseIdle(url);
  return async () => {
    await truncateOwnedTables(url);
  };
}
