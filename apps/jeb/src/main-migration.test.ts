import { expect, it, vi } from "vitest";
import { Store } from "./db.js";
import { publicBotPk } from "./homeserver.js";
import { migrateJeb } from "./jeb-migrate.js";

it.each([
  "JEB_ADMIN_TOKEN",
  "JEB_NLQ_TOKEN",
  "JEB_DATABASE_URL",
  "PUBCHI_RUNTIME_DATABASE_URL",
  "PUBCHI_MIGRATOR_DATABASE_URL",
  "PUBCHI_KNOWLEDGE_TOKEN",
  "PUBCHI_SELF_HOSTED_BRAIN_API_KEY",
  "JEB_HOMESERVER",
  "OPENAI_API_KEY",
  "MOONSHOT_API_KEY",
  "ANTHROPIC_API_KEY",
])("jeb-migrate rejects even an empty %s before opening the database", async (name) => {
  const env = process.env;
  const migrate = vi.spyOn(Store.prototype, "migrate").mockRejectedValueOnce(new Error("unexpected migration"));
  try {
    process.env = { DATABASE_URL: env.DATABASE_URL, JEB_BOT_PK: env.JEB_BOT_PK, [name]: "" };
    await expect(migrateJeb()).rejects.toThrow(`Jeb migration forbids ${name}`);
    expect(migrate).not.toHaveBeenCalled();
  } finally {
    process.env = env;
    migrate.mockRestore();
  }
});

it("all-role startup passes the signing identity to migrations and closes the store on failure", async () => {
  const secret = "45".repeat(32);
  vi.stubEnv("PUBKY_BOT_SECRET_KEY_HEX", secret);
  vi.stubEnv("JEB_BOT_PK", undefined);
  vi.stubEnv("JEB_NEXUS_URL", "http://127.0.0.1:9999");
  const failure = new Error("migration failed");
  const migrate = vi.spyOn(Store.prototype, "migrate").mockRejectedValueOnce(failure);
  const close = vi.spyOn(Store.prototype, "close");
  try {
    // The default role is "all". Stop at the migration boundary before spawning any workers.
    await expect(import("./jeb-main.js")).rejects.toBe(failure);
    expect(migrate).toHaveBeenCalledWith(publicBotPk(secret));
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
