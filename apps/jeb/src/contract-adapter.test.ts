import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminDatabaseUrl, rewriteDatabaseName } from "../../../tests/helpers/suite-database.js";
import JebAdapter, { contractChildEnv, type ContractEnv } from "./contract-adapter.js";
import { Store } from "./db.js";
import { publicBotPk } from "./homeserver.js";
import { DatabaseMigrator } from "./infrastructure/database/migrator.js";

vi.mock("node:child_process", () => ({
  spawn: vi.fn<() => Pick<ChildProcess, "kill" | "exitCode">>(() => ({
    kill: vi.fn<ChildProcess["kill"]>(),
    exitCode: 0,
  })),
}));

describe("JebAdapter.start", () => {
  const env: ContractEnv = {
    nexusUrl: "http://127.0.0.1:9999",
    homeserverPk: publicBotPk("cd".repeat(32)),
    signupToken: "test-signup-token",
    secretKeyHex: "ab".repeat(32),
    cannedReply: "test reply",
    modelDelayMs: 0,
    maxRepliesPerThread: 2,
    testnet: true,
  };

  beforeEach(() => {
    vi.stubEnv("JEB_CONTRACT_MODE", "1");
    vi.stubEnv("JEB_SKIP_MIGRATIONS", undefined);
    vi.stubEnv("PUBKY_BOT_SECRET_KEY_HEX", undefined);
    vi.mocked(spawn).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([undefined, publicBotPk("ef".repeat(32))])(
    "seeds a fresh database with the signing identity when parent JEB_BOT_PK is %s",
    async (parentPk) => {
      vi.stubEnv("JEB_BOT_PK", parentPk);
      vi.stubEnv("JEB_DB_URL_REASON", "postgres://example.invalid/real_reason");
      vi.stubEnv("JEB_DB_URL_INGEST", "postgres://example.invalid/real_ingest");
      vi.stubEnv("JEB_DB_URL_PUBLISH", "postgres://example.invalid/real_publish");
      const name = `jeb_vitest_contract_${process.pid}_${Date.now()}`;
      const pgUrl = rewriteDatabaseName(process.env.DATABASE_URL!, name);
      const admin = new pg.Client({ connectionString: adminDatabaseUrl(pgUrl) });
      const client = new pg.Client({ connectionString: pgUrl });
      const adapter = new JebAdapter();
      const expectedPk = publicBotPk(env.secretKeyHex);
      await admin.connect();
      try {
        await admin.query(`CREATE DATABASE ${name}`);
        try {
          await client.connect();
          const starting = adapter.start({ ...env, pgUrl });
          const parentDuringMigration = process.env.JEB_BOT_PK;
          await starting;
          expect(parentDuringMigration).toBe(parentPk);
          expect(process.env.JEB_BOT_PK).toBe(parentPk);
          expect(process.env.PUBKY_BOT_SECRET_KEY_HEX).toBeUndefined();
          const persona = await client.query("SELECT bot_pk FROM personas WHERE id = 'jeb'");
          expect(persona.rows).toEqual([{ bot_pk: expectedPk }]);
          const calls = vi.mocked(spawn).mock.calls;
          expect(calls.map(([, args]) => args[2])).toEqual(["ingest", "reason", "publish"]);
          for (const [, args, options] of calls) {
            expect(args[0]).toBe(resolve("apps/jeb/dist/jeb-main.js"));
            expect(options.env?.DATABASE_URL).toBe(pgUrl);
            expect(options.env?.JEB_BOT_PK).toBe(expectedPk);
            expect(options.env?.JEB_SKIP_MIGRATIONS).toBe("1");
          }
          for (const [, , options] of calls.filter(([, args]) => args[2] !== "publish")) {
            expect(Object.values(options.env!)).not.toContain(env.secretKeyHex);
          }
          const publisher = calls.find(([, args]) => args[2] === "publish");
          expect(publisher?.[2].env?.PUBKY_BOT_SECRET_KEY_HEX).toBe(env.secretKeyHex);
          await adapter.stop();
          vi.mocked(spawn).mockClear();
          vi.stubEnv("JEB_SKIP_MIGRATIONS", "1");
          const migrate = vi.spyOn(DatabaseMigrator.prototype, "runMigrations");
          await expect(adapter.start({ ...env, pgUrl, secretKeyHex: "ef".repeat(32) })).rejects.toThrow(
            /different bot/,
          );
          expect(spawn).not.toHaveBeenCalled();
          await adapter.start({ ...env, pgUrl });
          expect(migrate).not.toHaveBeenCalled();
          expect(spawn).toHaveBeenCalledTimes(3);
        } finally {
          await adapter.stop();
          await client.end();
          await admin.query(`DROP DATABASE ${name}`);
        }
      } finally {
        await admin.end();
      }
    },
  );

  it("closes the store and starts no children if migration fails", async () => {
    vi.spyOn(DatabaseMigrator.prototype, "runMigrations").mockRejectedValueOnce(new Error("migration failed"));
    const close = vi.spyOn(Store.prototype, "close");
    await expect(new JebAdapter().start(env)).rejects.toThrow("migration failed");
    expect(close).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
  });
});

/** Mirrors the base env JebAdapter.start builds (process.env + JEB_* config). */
const base: NodeJS.ProcessEnv = {
  PATH: "/usr/bin",
  DATABASE_URL: "postgres://contract@127.0.0.1:5432/jeb_contract",
  JEB_BOT_PK: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  JEB_NEXUS_URL: "https://nexus.staging.pubky.app",
  JEB_HOMESERVER: "homeserverpk",
  JEB_SIGNUP_TOKEN: "signup-token-value",
  JEB_CANNED_REPLY: "canned reply",
  JEB_MODEL_DELAY_MS: "0",
  JEB_MODEL_API_KEY: "sk-contract-model-key",
  JEB_POLL_MS: "40",
  JEB_ADMIN_PORT: "9901",
  ADMIN_TOKEN: "admin-token-value",
  PUBKY_BOT_SECRET_KEY_HEX: "ab".repeat(32),
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  GITHUB_TOKEN: "ghp_unrelated",
  NPM_TOKEN: "npm_unrelated",
};

const FORBIDDEN = [
  "PUBKY_BOT_SECRET_KEY_HEX",
  "JEB_SIGNUP_TOKEN",
  "JEB_HOMESERVER",
  "JEB_ADMIN_PORT",
  "ADMIN_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
];

describe("contractChildEnv (contract-adapter child env uses the allowlists)", () => {
  it("reason child gets config and model key but no unrelated secrets", () => {
    const out = contractChildEnv(base, "reason");
    expect(out.DATABASE_URL).toBe("postgres://contract@127.0.0.1:5432/jeb_contract");
    expect(out.JEB_MODEL_API_KEY).toBe("sk-contract-model-key");
    expect(out.JEB_CANNED_REPLY).toBe("canned reply");
    expect(out.JEB_NEXUS_URL).toBe("https://nexus.staging.pubky.app");
    for (const name of FORBIDDEN) expect(out[name]).toBeUndefined();
    for (const name of Object.keys(out)) expect(name.startsWith("PUBKY_BOT_")).toBe(false);
  });

  it("ingest child gets shared config only — no model key, no unrelated secrets", () => {
    const out = contractChildEnv(base, "ingest");
    expect(out.DATABASE_URL).toBe("postgres://contract@127.0.0.1:5432/jeb_contract");
    expect(out.JEB_MODEL_API_KEY).toBeUndefined();
    for (const name of FORBIDDEN) expect(out[name]).toBeUndefined();
    for (const name of Object.keys(out)) expect(name.startsWith("PUBKY_BOT_")).toBe(false);
  });

  it("JEB_ADMIN_PORT never reaches children on this path, so they cannot bind the admin listener", () => {
    expect(contractChildEnv(base, "reason").JEB_ADMIN_PORT).toBeUndefined();
    expect(contractChildEnv(base, "ingest").JEB_ADMIN_PORT).toBeUndefined();
  });

  it("publish child receives signing key and admin config, never JEB_GITHUB_TOKEN or unrelated secrets", () => {
    const out = contractChildEnv(
      { ...base, JEB_GITHUB_TOKEN: "jeb-gh-readonly-token", GH_TOKEN: "test-unrelated-gh-token" },
      "publish",
    );
    expect(out.PUBKY_BOT_SECRET_KEY_HEX).toBe(base.PUBKY_BOT_SECRET_KEY_HEX);
    expect(out.DATABASE_URL).toBe(base.DATABASE_URL);
    expect(out.JEB_GITHUB_TOKEN).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.GH_TOKEN).toBeUndefined();
    expect(out.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(out.NPM_TOKEN).toBeUndefined();
    expect(out.JEB_MODEL_API_KEY).toBeUndefined();
  });
});
