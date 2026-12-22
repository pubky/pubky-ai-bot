import {
  MOONSHOT_BASE_URL,
  OLLAMA_BASE_URL,
  hostnameFromBaseUrl,
  type BrainId,
  type CreateBrainOptions,
} from "@pubky/bot-kit/brain";

function brainId(raw: string | undefined): BrainId {
  const id = raw?.trim().toLowerCase() || "moonshot";
  if (id === "moonshot" || id === "openai-compatible" || id === "ollama") return id;
  throw new Error(`invalid JEB_JUDGE_BRAIN '${id}'`);
}

function baseUrlFor(id: BrainId, raw: string | undefined): string {
  if (raw?.trim()) return raw.trim();
  if (id === "moonshot") return MOONSHOT_BASE_URL;
  if (id === "ollama") return OLLAMA_BASE_URL;
  throw new Error("JEB_JUDGE_BASE_URL is required for an openai-compatible judge");
}

/**
 * Judge settings. Unset values follow Jeb's own model, but Jeb's key is only
 * reused on the host it already goes to.
 */
export function judgeConfigFromEnv(env: NodeJS.ProcessEnv): CreateBrainOptions & { model: string } {
  const jebId = brainId(env.JEB_BRAIN);
  const id = brainId(env.JEB_JUDGE_BRAIN ?? env.JEB_BRAIN);
  const ownUrl = env.JEB_JUDGE_BASE_URL?.trim();
  const baseUrl = baseUrlFor(id, ownUrl || (id === jebId ? env.JEB_MODEL_BASE_URL : undefined));
  const sameHost = hostnameFromBaseUrl(baseUrl) === hostnameFromBaseUrl(baseUrlFor(jebId, env.JEB_MODEL_BASE_URL));
  const model = env.JEB_JUDGE_MODEL?.trim();
  if (!model && !sameHost) throw new Error("missing env: JEB_JUDGE_MODEL");
  let apiKey = env.JEB_JUDGE_API_KEY?.trim();
  if (!apiKey && id !== "ollama") {
    if (!sameHost) throw new Error("missing env: JEB_JUDGE_API_KEY");
    apiKey = env.JEB_MODEL_API_KEY?.trim();
    if (!apiKey) throw new Error("missing env: JEB_JUDGE_API_KEY or JEB_MODEL_API_KEY");
  }
  const rawTemperature = env.JEB_JUDGE_TEMPERATURE?.trim();
  const temperature = rawTemperature ? Number(rawTemperature) : 1;
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new Error("invalid JEB_JUDGE_TEMPERATURE");
  }
  return {
    id,
    model: model || env.JEB_MODEL?.trim() || "kimi-k3.1-pro",
    apiKey,
    baseUrl,
    temperature,
    egressDangerous: env.JEB_BRAIN_EGRESS_DANGEROUS === "1",
  };
}
