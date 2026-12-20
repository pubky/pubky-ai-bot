import type pg from "pg";
import { scoutSwitchBlocked } from "../scout/budget.js";
import { ScoutClient } from "../scout/client.js";
import { ensureScoutSchemaCache, refreshScoutSchema, stopScoutSchemaCache } from "../scout/schema-cache.js";
import type { ScoutToolsConfig, ScoutEnvSwitchOn } from "../scout/scout-config.js";
import type { IntentRegexTables } from "./intent.js";
import {
  assertNlqBindAllowed,
  isLoopbackBind,
  listenNlq,
  nlqBind,
  parseNlqDailyQueries,
  parseNlqPort,
} from "./http.js";

export type NlqProcessConfig = ScoutToolsConfig & {
  nexusUrl?: string;
  nlqPort?: number;
  nlqBind?: string;
  nlqDailyQueries?: number;
  scoutSchemaRefreshMs?: number;
  skipSchemaRefresh?: boolean;
};

/**
 * Thin NL query process: no key material, no PublishStore, Scout tools only
 * through createScoutTools (via queryNlq).
 */
export async function runNlqProcess(opts: {
  cfg: NlqProcessConfig;
  assertNoKeyMaterial: () => void;
  envSwitchOn?: ScoutEnvSwitchOn;
  token?: string;
  allowNonLoopback?: boolean;
  pool: pg.Pool;
  tables: IntentRegexTables;
  storeSwitchOn?: () => Promise<boolean>;
}): Promise<() => Promise<void>> {
  opts.assertNoKeyMaterial();
  const bind = nlqBind(opts.cfg.nlqBind);
  if (!isLoopbackBind(bind)) {
    assertNlqBindAllowed(bind, opts.allowNonLoopback);
  }
  const client = new ScoutClient(opts.cfg, opts.pool);
  const storeSwitchOn = opts.storeSwitchOn ?? (async () => false);
  const switchBlocked = () => scoutSwitchBlocked(storeSwitchOn, opts.envSwitchOn);
  if (!(await switchBlocked())) {
    await refreshScoutSchema(client);
  }
  ensureScoutSchemaCache(
    {
      scoutUrl: opts.cfg.scoutUrl,
      scoutTimeoutMs: opts.cfg.scoutTimeoutMs,
      skipSchemaRefresh: opts.cfg.skipSchemaRefresh,
      scoutSchemaRefreshMs: opts.cfg.scoutSchemaRefreshMs ?? 21_600_000,
    },
    client,
    { switchBlocked },
  );
  const listening = await listenNlq({
    cfg: opts.cfg,
    pool: opts.pool,
    tables: opts.tables,
    storeSwitchOn,
    envSwitchOn: opts.envSwitchOn,
    token: opts.token,
    allowNonLoopback: opts.allowNonLoopback,
    client,
    nlqDailyQueries: opts.cfg.nlqDailyQueries ?? parseNlqDailyQueries(),
    port: opts.cfg.nlqPort ?? parseNlqPort(),
    bind,
  });
  return async () => {
    await new Promise<void>((resolve) => listening.server.close(() => resolve()));
    stopScoutSchemaCache();
  };
}
