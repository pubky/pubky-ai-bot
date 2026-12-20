/** Narrow config surface Scout consumes. Jeb `Config` is a structural superset. */
export type ScoutClientConfig = {
  scoutUrl: string;
  scoutTimeoutMs: number;
  scoutLimitMax: number;
  scoutMaxQps?: number;
  scoutBreaker?: { failures: number; windowMs: number; cooldownMs: number };
};

export type ScoutBudgetConfig = {
  persistentCallerPrefixes?: readonly string[];
  scoutPerMentionCap: number;
  scoutDailyCeiling: number;
  scoutRawPerUserDaily: number;
  scoutRawGlobalDaily: number;
};

export type ScoutToolsConfig = ScoutClientConfig &
  ScoutBudgetConfig & {
    scoutEnabled: boolean;
    scoutRawEnabled: boolean;
    scoutProfilePropMax: number;
    scoutClaimantCap: number;
  };

export type ScoutSchemaCacheConfig = Pick<ScoutClientConfig, "scoutUrl" | "scoutTimeoutMs"> & {
  scoutSchemaRefreshMs: number;
  skipSchemaRefresh?: boolean;
};

export type ScoutCanaryConfig = ScoutSchemaCacheConfig & {
  scoutCanaryUnknownThreshold: number;
};

export type ScoutEnvSwitchOn = (name: "scout" | "global") => boolean;
