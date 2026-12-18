import { expect, it, vi } from "vitest";
import { Store } from "./db.js";
import { publicBotPk } from "./homeserver.js";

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
