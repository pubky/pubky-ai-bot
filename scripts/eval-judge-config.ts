import {
  MOONSHOT_BASE_URL,
  OLLAMA_BASE_URL,
  hostnameFromBaseUrl,
  isLoopbackHost,
  type BrainId,
  type CreateBrainOptions,
} from "@pubky/bot-kit/brain";

function brainId(raw: string | undefined, name: string): BrainId {
  const id = raw?.trim().toLowerCase() || "moonshot";
  if (id === "moonshot" || id === "openai-compatible" || id === "ollama") return id;
  throw new Error(`invalid ${name} '${id}'`);
}

function defaultBaseUrl(id: string): string | undefined {
  if (id === "moonshot") return MOONSHOT_BASE_URL;
  return id === "ollama" ? OLLAMA_BASE_URL : undefined;
}

/** Same scheme, host and port, over HTTPS unless it stays on this machine. */
function mayReuseKey(judgeUrl: string, jebUrl: string | undefined): boolean {
  if (!jebUrl || !URL.canParse(jebUrl)) return false;
  const judge = new URL(judgeUrl);
  if (judge.origin !== new URL(jebUrl).origin) return false;
  return judge.protocol === "https:" || isLoopbackHost(hostnameFromBaseUrl(judgeUrl));
}

/**
 * Judge settings. Unset values follow Jeb's own model, but Jeb's key is only
 * reused at the exact origin it already goes to. Jeb's settings are not
 * checked when the judge has its own.
 */
export function judgeConfigFromEnv(env: NodeJS.ProcessEnv): CreateBrainOptions & { model: string } {
  const ownBrain = env.JEB_JUDGE_BRAIN?.trim();
  const id = ownBrain ? brainId(ownBrain, "JEB_JUDGE_BRAIN") : brainId(env.JEB_BRAIN, "JEB_BRAIN");
  const jebId = env.JEB_BRAIN?.trim().toLowerCase() || "moonshot";
  const jebUrl = env.JEB_MODEL_BASE_URL?.trim() || defaultBaseUrl(jebId);
  const baseUrl = env.JEB_JUDGE_BASE_URL?.trim() || (id === jebId ? jebUrl : defaultBaseUrl(id));
  if (!baseUrl) throw new Error("JEB_JUDGE_BASE_URL is required for an openai-compatible judge");
  // hostnameFromBaseUrl repeats an invalid URL in its message, and that can hold a password.
  if (!URL.canParse(baseUrl)) throw new Error("the judge URL is not valid");
  const { protocol, username, password, search, hash } = new URL(baseUrl);
  // Without a scheme, `user:password@host` parses with the user name as the protocol.
  if (protocol !== "https:" && protocol !== "http:")
    throw new Error("the judge URL must start with https:// or http://");
  if (username || password) throw new Error("the judge URL must not contain credentials");
  if (search || hash) throw new Error("the judge URL must not contain a query or fragment");
  const followsJeb = mayReuseKey(baseUrl, jebUrl);
  const model = env.JEB_JUDGE_MODEL?.trim();
  if (!model && !followsJeb) throw new Error("missing env: JEB_JUDGE_MODEL");
  let apiKey = env.JEB_JUDGE_API_KEY?.trim();
  if (!apiKey && id !== "ollama") {
    if (!followsJeb) throw new Error("missing env: JEB_JUDGE_API_KEY");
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
