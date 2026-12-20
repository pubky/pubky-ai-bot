import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";

const argv = process.argv;
const env = process.env;

afterEach(() => {
  process.argv = argv;
  process.env = env;
  vi.restoreAllMocks();
  vi.doUnmock("../apps/jeb/dist/signing-key.js");
  vi.doUnmock("@pubky/jeb/runtime");
  vi.resetModules();
});

function setRole(role: string) {
  process.argv = [process.execPath, "main.js", "--role", role];
  process.env = {
    DATABASE_URL: "postgres://test@127.0.0.1:1/unused",
    JEB_NEXUS_URL: "https://nexus.example",
    JEB_SCOUT_URL: "https://scout.example",
    JEB_BRAIN: "moonshot",
    ...(role === "pubchi" ? { JEB_MODEL_API_KEY: "test-key" } : {}),
  };
}

const keylessRoles = ["pubchi", "pubchi-migrate", "nlq"];

it.each(keylessRoles)("starts %s without importing Jeb's signing-key loader", async (role) => {
  setRole(role);
  const load = vi.fn<() => never>(() => {
    throw new Error("unexpected signing-key import");
  });
  vi.doMock("../apps/jeb/dist/signing-key.js", load);
  if (role !== "nlq") vi.doMock("@pubky/jeb/runtime", load);
  // Exercise the real role dispatch and config validation, stopping before database access.
  const stop = new Error("reached database setup");
  vi.spyOn(pg, "Pool").mockImplementation(function () {
    throw stop;
  });
  await expect(import("./main.js")).rejects.toBe(stop);
  expect(load).not.toHaveBeenCalled();
});

for (const role of keylessRoles) {
  const keyNames = ["PUBKY_BOT_SECRET_KEY_HEX", "PUBKY_BOT_SECRET_KEY_FILE", "PUBKY_BOT_MNEMONIC"];
  it.each(
    keyNames.flatMap((name) => [
      { name, value: "forbidden-test-value" },
      { name, value: "" },
    ]),
  )(`${role} rejects $name set to "$value" before opening a database connection`, async ({ name, value }) => {
    setRole(role);
    process.env[name] = value;
    const pool = vi.spyOn(pg, "Pool");
    await expect(import("./main.js")).rejects.toThrow(
      role === "nlq" ? /key material must not be present/ : new RegExp(`forbids ${name}`),
    );
    expect(pool).not.toHaveBeenCalled();
  });
}

it.each([
  "ingest",
  "reason",
  "ingest-knowledge",
  "requeue",
  "optouts",
  "drafts",
  "collections",
  "scout-canary",
  "weekly",
  "projects",
  "nlq",
  "--recover-legacy-post-ids",
])("rejects signing variables in %s before configuration or CLI side effects", async (role) => {
  for (const name of ["PUBKY_BOT_SECRET_KEY_HEX", "PUBKY_BOT_SECRET_KEY_FILE", "PUBKY_BOT_MNEMONIC"]) {
    for (const value of ["", "forbidden-test-value"]) {
      vi.resetModules();
      setRole(role);
      if (role === "--recover-legacy-post-ids") process.argv.splice(2, 2, role);
      process.env.JEB_WRITER_EPOCH = "invalid";
      process.env[name] = value;
      await expect(import("./main.js")).rejects.toThrow(/key material must not be present/);
    }
  }
});

it.each([
  { args: ["--role"], reason: "Missing" },
  { args: ["--role", "ingest", "--role", "publish"], reason: "Repeated" },
])("rejects malformed role flags before loading the default publisher", async ({ args, reason }) => {
  setRole("ingest");
  process.argv = [...process.argv.slice(0, 2), ...args];
  await expect(import("./main.js")).rejects.toThrow(reason + " --role");
});

it.each(["dashboard", "ingest"])("rejects signing variables before running %s", async (script) => {
  setRole("ingest");
  process.env.PUBKY_BOT_SECRET_KEY_FILE = "";
  delete process.env.DATABASE_URL;
  const start = script === "ingest" ? import("../scripts/ingest.js") : import("../scripts/dashboard.js");
  await expect(start).rejects.toThrow(/key material must not be present/);
});

it.each(["all", "publish", "tags"])("still requires a signing key for %s", async (role) => {
  setRole(role);
  await expect(import("./main.js")).rejects.toThrow(/PUBKY_BOT_SECRET_KEY_HEX.*is required/);
});

for (const role of ["pubchi", "pubchi-migrate"]) {
  const start = () => (role === "pubchi" ? import("@pubky/pubchi/runtime") : import("@pubky/pubchi/migrate"));

  it(`starts the dedicated ${role} entry without a role flag or Jeb configuration`, async () => {
    setRole(role);
    process.argv = process.argv.slice(0, 2);
    process.env.JEB_WRITER_EPOCH = "invalid";
    const load = vi.fn<() => never>(() => {
      throw new Error("unexpected Jeb startup");
    });
    vi.doMock("@pubky/jeb/runtime", load);
    vi.doMock("../apps/jeb/dist/signing-key.js", load);
    const stop = new Error("reached pool");
    vi.spyOn(pg, "Pool").mockImplementation(function () {
      throw stop;
    });
    await expect(start()).rejects.toBe(stop);
    expect(load).not.toHaveBeenCalled();
  });

  it.each(["all", "publish", role === "pubchi" ? "pubchi-migrate" : "pubchi"])(
    `${role} refuses to switch to %s before opening the database`,
    async (other) => {
      setRole(role);
      process.argv[3] = other;
      const pool = vi.spyOn(pg, "Pool");
      await expect(start()).rejects.toThrow("Unexpected arguments for " + role);
      expect(pool).not.toHaveBeenCalled();
    },
  );
}
