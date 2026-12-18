import path from "node:path";
import type { Config } from "../config.js";
import { systemPrompt } from "../compose.js";
import type { ThreadPromptIdentity } from "../context.js";
import { identityDisclosure, longFormDisclosure } from "./disclosure.js";
import { resolveCapabilities, type ResolvedCapabilities } from "./capabilities.js";
import { loadPersonaRegistry, type RegisteredPersona } from "./registry.js";
import type { CapabilityId, PersonaBinding, PersonaPack } from "./schema.js";

export interface RuntimePersona {
  snapshot: RegisteredPersona;
  policyUrl: string;
  capabilities: ResolvedCapabilities;
  systemPrompt: string;
  threadIdentity: ThreadPromptIdentity;
  identityDisclosure: string;
  longFormFooter: string;
}

export const PACK_RUNTIME_CONSUMERS: Readonly<Record<string, string>> = {
  schema_version: "registry.pack_schema",
  id: "ingest.work_snapshot",
  version: "ingest.work_snapshot",
  "disclosure.kind": "profile_identity_longform_disclosure",
  corpus_namespace: "answer.snapshot_evidence",
  "voice.assistant_role_label": "context.assistant_role",
  "voice.intro_line": "context.thread_intro",
  "capabilities.allow": "answer.capability_intersection",
};

export const BINDING_RUNTIME_CONSUMERS: Readonly<Record<string, string>> = {
  schema_version: "registry.binding_schema",
  persona_id: "registry.pack_binding_match",
  pack_version: "registry.pack_binding_match",
  "identity.display_name": "compose.system_prompt",
  "identity.operator": "compose.system_prompt",
  "identity.profile_template": "registry.profile_loader",
  "identity.policy_url": "answer.identity_source",
  "budgets.daily_tokens": "token_ledger.persona_daily_layer",
  "budgets.per_user_daily_tokens": "token_ledger.persona_user_layer",
  "budgets.web_calls_per_mention": "answer.web_per_mention_lower_of",
  "budgets.web_calls_daily": "web_budget.persona_daily_layer",
  "budgets.scout_calls_per_mention": "scout_budget.persona_per_mention_lower_of",
  "budgets.scout_calls_daily": "scout_budget.persona_daily_layer",
  "budgets.image_tokens_daily": "token_ledger.persona_image_layer",
};

export function runtimePackContract(pack: PersonaPack): PersonaPack {
  return {
    schema_version: pack.schema_version,
    id: pack.id,
    version: pack.version,
    disclosure: { kind: pack.disclosure.kind },
    corpus_namespace: pack.corpus_namespace,
    voice: {
      assistant_role_label: pack.voice.assistant_role_label,
      intro_line: pack.voice.intro_line,
    },
    capabilities: { allow: [...pack.capabilities.allow] },
  };
}

export function runtimeBindingContract(binding: PersonaBinding): PersonaBinding {
  return {
    schema_version: binding.schema_version,
    persona_id: binding.persona_id,
    pack_version: binding.pack_version,
    identity: {
      display_name: binding.identity.display_name,
      operator: binding.identity.operator,
      profile_template: binding.identity.profile_template,
      policy_url: binding.identity.policy_url,
    },
    budgets: {
      daily_tokens: binding.budgets.daily_tokens,
      per_user_daily_tokens: binding.budgets.per_user_daily_tokens,
      web_calls_per_mention: binding.budgets.web_calls_per_mention,
      web_calls_daily: binding.budgets.web_calls_daily,
      scout_calls_per_mention: binding.budgets.scout_calls_per_mention,
      scout_calls_daily: binding.budgets.scout_calls_daily,
      image_tokens_daily: binding.budgets.image_tokens_daily,
    },
  };
}

export function personaThreadIdentity(pack: PersonaPack): ThreadPromptIdentity {
  return {
    assistantRoleLabel: pack.voice.assistant_role_label,
    introLine: (botPk) => pack.voice.intro_line.replaceAll("{bot_pk}", botPk),
  };
}

export function personaSystemPrompt(_pack: PersonaPack, binding: PersonaBinding, appUrl: string): string {
  return systemPrompt(appUrl, {
    displayName: binding.identity.display_name,
    operator: binding.identity.operator,
  });
}

export function createRuntimePersona(
  persona: RegisteredPersona,
  opts: { appUrl: string; deploymentAvailable?: ReadonlySet<CapabilityId> },
): RuntimePersona {
  const pack = runtimePackContract(persona.pack);
  const binding = runtimeBindingContract(persona.binding);
  // The binding is part of the immutable snapshot on queued work. Resolve the
  // moved article for display without changing that snapshot or custom URLs.
  const policyUrl = binding.identity.policy_url;
  return Object.freeze({
    snapshot: persona,
    policyUrl:
      pack.id === "jeb" &&
      policyUrl === "https://github.com/BitcoinErrorLog/pubky-ai-bot/blob/deploy/pubchi-v1/content/announcement.json"
        ? "https://github.com/pubky/pubky-ai-bot/blob/main/content/announcement.json"
        : policyUrl,
    capabilities: resolveCapabilities(pack, opts.deploymentAvailable),
    systemPrompt: personaSystemPrompt(pack, binding, opts.appUrl),
    threadIdentity: personaThreadIdentity(pack),
    identityDisclosure: identityDisclosure(pack.disclosure.kind),
    longFormFooter: longFormDisclosure(pack.disclosure.kind),
  });
}

export interface PersonaWorkSnapshot {
  id: string;
  version: string;
  hash: string;
}

export function personaWorkSnapshot(persona: RuntimePersona): PersonaWorkSnapshot {
  return {
    id: persona.snapshot.pack.id,
    version: persona.snapshot.pack.version,
    hash: persona.snapshot.snapshotHash,
  };
}

/** Evidence tool-trace entry the publisher checks before PUTting a reply. */
export function personaSnapshotTrace(
  snapshot: PersonaWorkSnapshot | undefined,
): Array<{ persona_snapshot: PersonaWorkSnapshot }> {
  return snapshot ? [{ persona_snapshot: snapshot }] : [];
}

export function matchesPersonaSnapshot(value: unknown, persona: RuntimePersona): boolean {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as { id?: unknown; version?: unknown; hash?: unknown };
  return (
    snapshot.id === persona.snapshot.pack.id &&
    snapshot.version === persona.snapshot.pack.version &&
    snapshot.hash === persona.snapshot.snapshotHash
  );
}

export function loadRuntimePersona(cfg: Pick<Config, "appUrl">, env: NodeJS.ProcessEnv = process.env): RuntimePersona {
  const repositoryRoot = path.resolve(env.JEB_PERSONA_REPOSITORY_ROOT?.trim() || process.cwd());
  const manifestDir = path.resolve(repositoryRoot, env.JEB_PERSONA_MANIFEST_DIR?.trim() || "personas");
  const enabled = (env.JEB_ENABLED_PERSONAS ?? "jeb")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const defaultPersona = env.JEB_DEFAULT_PERSONA?.trim() || "jeb";
  const registry = loadPersonaRegistry({ repositoryRoot, manifestDir, enabledPersonaIds: enabled });
  return createRuntimePersona(registry.get(defaultPersona), { appUrl: cfg.appUrl });
}
