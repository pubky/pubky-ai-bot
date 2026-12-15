import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Store } from "./db.js";
import { publicBotPk } from "./homeserver.js";
import { ingestChildEnv, publishChildEnv, reasonChildEnv } from "./keys.js";
import { assertContractGuard } from "./contract-guard.js";
import type { ContractEnv, DebugLastContext } from "pubky-bot-contract";

export type { ContractEnv, DebugLastContext };
export { assertContractGuard };

/**
 * Child env for the contract harness: the same explicit allowlists the
 * `--role all` supervisor uses (src/keys.ts). Only allowlisted vars reach each
 * child role: ingest and reason never receive PUBKY_BOT_* key material,
 * JEB_SIGNUP_TOKEN, ADMIN_TOKEN, or JEB_ADMIN_PORT; publish never receives
 * JEB_GITHUB_TOKEN, GITHUB_TOKEN, GH_TOKEN, or unrelated parent secrets
 * (AWS_SECRET_ACCESS_KEY, NPM_TOKEN, ...).
 */
export function contractChildEnv(base: NodeJS.ProcessEnv, role: "ingest" | "reason" | "publish"): NodeJS.ProcessEnv {
  if (role === "reason") return reasonChildEnv(base);
  if (role === "publish") return publishChildEnv(base);
  return ingestChildEnv(base);
}

export default class JebAdapter {
  private children: ChildProcess[] = [];
  private store: Store | null = null;
  private last: DebugLastContext | undefined;

  debugLastContext(): DebugLastContext | undefined {
    return this.last;
  }

  async start(env: ContractEnv): Promise<void> {
    assertContractGuard(env.nexusUrl);
    const databaseUrl = env.pgUrl?.trim() || process.env.DATABASE_URL?.trim();
    if (!databaseUrl) throw new Error("DATABASE_URL missing (and env.pgUrl unset)");
    const botPk = publicBotPk(env.secretKeyHex);
    const store = new Store(databaseUrl);
    try {
      await store.migrate(botPk);
      // Migration 110 seeds the identity once. Reusing a previous suite's
      // database would route new work to its original target_bot_pk.
      const identity = await store.pool.query<{ bot_pk: string }>("SELECT bot_pk FROM personas WHERE id = 'jeb'");
      if (identity.rows[0]?.bot_pk !== botPk) {
        throw new Error("Contract database belongs to a different bot or has no identity. Use a fresh database.");
      }
    } catch (error) {
      await store.close();
      throw error;
    }
    this.store = store;
    const here = path.dirname(fileURLToPath(import.meta.url));
    const mainJs = path.resolve(here, "../dist/main.js");
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: databaseUrl,
      // The harness owns a single database, regardless of supervisor settings.
      JEB_DB_URL_INGEST: undefined,
      JEB_DB_URL_REASON: undefined,
      JEB_NEXUS_URL: env.nexusUrl,
      JEB_HOMESERVER: env.homeserverPk,
      JEB_SIGNUP_TOKEN: env.signupToken,
      JEB_CANNED_REPLY: env.cannedReply,
      JEB_MODEL_DELAY_MS: String(env.modelDelayMs),
      JEB_MAX_REPLIES_PER_THREAD: String(env.maxRepliesPerThread),
      JEB_MAX_PER_USER_PER_HOUR: "10000",
      JEB_MAX_AGE_MINUTES: "0",
      JEB_POLL_MS: "40",
      JEB_TESTNET: env.testnet ? "1" : "0",
      JEB_BOT_PK: botPk,
      JEB_DAILY_TOKEN_BUDGET: "10000000",
    };
    const spawnRole = (role: "ingest" | "reason" | "publish", envExtra: NodeJS.ProcessEnv) => {
      const child = spawn(process.execPath, [mainJs, "--role", role], {
        env: { ...envExtra, JEB_SKIP_MIGRATIONS: "1" },
        stdio: ["ignore", "inherit", "inherit"],
      });
      this.children.push(child);
    };
    spawnRole("ingest", contractChildEnv(base, "ingest"));
    spawnRole("reason", contractChildEnv(base, "reason"));
    spawnRole(
      "publish",
      contractChildEnv(
        {
          ...base,
          PUBKY_BOT_SECRET_KEY_HEX: env.secretKeyHex,
        },
        "publish",
      ),
    );
  }

  async stop(): Promise<void> {
    if (this.store) {
      this.last = { ancestors: await this.store.getDebugAncestors() };
      await this.store.close();
      this.store = null;
    }
    for (const c of this.children) c.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    for (const c of this.children) {
      if (c.exitCode === null) c.kill("SIGKILL");
    }
    this.children = [];
  }
}
