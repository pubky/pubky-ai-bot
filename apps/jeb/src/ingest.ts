import type { Config } from "./config.js";
import { Store } from "./db.js";
import { listenHealth, closeServer } from "./health.js";
import { metrics } from "./metrics.js";
import { Nexus } from "./nexus.js";
import { assertNoKeyMaterial } from "./keys.js";
import { envSwitchOn } from "./switches.js";
import {
  ingestOne as engineIngestOne,
  maxProcessedTs,
  runIngest as engineRunIngest,
  type IngestStore,
  type MaintenanceWindow,
} from "./engine/ingest.js";
import type { Notification } from "./types.js";
import { loadRuntimePersona, personaWorkSnapshot } from "./personas/runtime.js";

export { maxProcessedTs };
export type { IngestStore, MaintenanceWindow };

export async function ingestOne(
  store: Store,
  botPk: string,
  n: Notification,
  workStaleMs?: number,
  personaSnapshot?: {
    id: string;
    version: string;
    hash: string;
  },
  maintenanceWindows?: readonly MaintenanceWindow[],
  nowMs?: number,
): Promise<boolean> {
  return engineIngestOne(
    store,
    botPk,
    n,
    workStaleMs,
    (status) => metrics.incrementMentions(status),
    personaSnapshot,
    maintenanceWindows,
    nowMs,
  );
}

/** Consumer persona `global` OR `ingest` switch; a store without persona switches fails closed. */
export function personaIngestGate(personaId: string): (store: IngestStore) => Promise<boolean> {
  return async (store) => (store instanceof Store ? store.personaSwitchOn(personaId, "ingest") : true);
}

export async function runIngest(cfg: Config, aggregateReadiness = false): Promise<() => Promise<void>> {
  const persona = loadRuntimePersona(cfg);
  return engineRunIngest(
    {
      ...cfg,
      personaSnapshot: personaWorkSnapshot(persona),
    },
    {
      createStore: (url) => new Store(url),
      createNexus: (url, timeoutMs) => new Nexus(url, timeoutMs),
      listenHealth: (port, lastPoll, host, extra) =>
        listenHealth("ingest", port, lastPoll, host, extra, aggregateReadiness),
      closeServer,
      envSwitchOn,
      personaIngestBlocked: personaIngestGate(persona.snapshot.pack.id),
      assertNoKeyMaterial,
      incrementMentions: (status) => metrics.incrementMentions(status),
    },
  );
}
