export * from "./http.js";
export * from "./log.js";
export * from "./concurrency.js";
export * from "./shutdown.js";
export * from "./base32.js";
export * from "./crockford.js";
export * from "./text-normalize.js";
export * from "./nexus-schema.js";
export * from "./types.js";

// nexus
export * from "./nexus/nexus.js";
export * from "./nexus/tools.js";

// policy
export type { Queryable } from "./queue/queryable.js";
export * from "./policy/switches.js";
export {
  killSwitchOn,
  switchOn,
  setSwitch,
  type SwitchStore,
} from "./queue/switch-store.js";
// end policy

// security
export * from "./security/secret-scrub.js";
export * from "./security/injection-detector.js";
export * from "./security/tool-screen.js";
export * from "./security/keyless.js";
// end security
// scout
export * from "./scout/client.js";
export * from "./scout/guard.js";
export * from "./scout/templates.js";
export * from "./scout/tools.js";
export * from "./scout/budget.js";
export * from "./scout/types.js";
export * from "./scout/canary.js";
export * from "./scout/limiter.js";
export * from "./scout/schema-cache.js";
export * from "./scout/schema-deps.js";
export * from "./scout/schema-model.js";
export * from "./scout/schema-refs.js";
export * from "./scout/schema-summary.js";
export * from "./scout/scout-config.js";
export { buildScoutSystemAddendum } from "./scout/addendum.js";
// end scout

// web
export * from "./web/brave.js";
export * from "./web/budget.js";
export * from "./web/error.js";
export * from "./web/kimi.js";
export * from "./web/tools.js";
export * from "./web/urls.js";
export type {
  WebBraveConfig,
  WebBudgetConfig,
  WebKimiConfig,
  KimiAuthority,
  WebProvider,
  WebToolsConfig,
} from "./web/web-config.js";
export { insertWebQuery, type WebQueryInsert, type WebStore } from "./web/web-store.js";
// end web
// knowledge
export * from "./knowledge/types.js";
export * from "./knowledge/chunker.js";
export * from "./knowledge/glob.js";
export * from "./knowledge/html.js";
export * from "./knowledge/robots.js";
export * from "./knowledge/bounded-body.js";
export * from "./knowledge/http-site.js";
export {
  modelCacheDir,
  embedDtype,
  localFilesOnly,
  skipEmbeddingWarmup,
  warmLocalEmbeddings,
  disposeLocalEmbeddings,
  localEmbedder,
  openaiCompatibleEmbedder,
  embedderFromEnv,
  assertDimension,
  toSqlVector,
  KnowledgeUnavailableError,
  type Embedder,
  type EmbedRuntime,
  type EmbedDtype,
  type KnowledgeUnavailablePayload,
} from "./knowledge/embed.js";
export {
  extraTsquery,
  embeddingQuery,
  EMPTY_QUERY_EXPANSION,
  GENERIC_HISTORICAL_CUE,
  type AliasGroup,
  type ProductCue,
  type QueryExpansionConfig,
} from "./knowledge/query.js";
export {
  KnowledgeStore,
  isHistoricalQuery,
  SUSPECT_SCORE_FACTOR,
  EMPTY_RETRIEVAL_CONFIG,
  DEFAULT_STATUS_WEIGHT_CURRENT,
  DEFAULT_STATUS_WEIGHT_HISTORICAL,
  DEFAULT_KIND_WEIGHT,
  type RetrievalConfig,
  type PathBoostRule,
  type ExplainHit,
} from "./knowledge/store.js";
export { retrieveKnowledge, publicRetrievalPayload } from "./knowledge/retrieve.js";
export {
  assertRemoteKnowledgeUrl,
  createRemoteKnowledgeClient,
  RemoteKnowledgeError,
  type RemoteKnowledgeClient,
  type RemoteKnowledgePayload,
} from "./knowledge/remote-client.js";
export {
  evaluateGate,
  refusePath,
  refuseContent,
  logRefusal,
  EMPTY_GATE_RULES,
  type GateResult,
  type GateRules,
  type EvaluateGate,
  type PathPatternRule,
  type ContentPatternRule,
} from "./knowledge/gate.js";
export { parseManifest, loadManifest } from "./knowledge/manifest.js";
export { persistKnowledgeEvidence, lastRetrievalBinder } from "./knowledge/evidence.js";
export {
  ingestSource,
  emptyMetrics,
  contentHash,
  cloneGitSource,
  listSourceFiles,
  readSourceFile,
  gitChildEnv,
  GIT_SOURCE_URL,
  HTTP_SOURCE_MAX_BYTES,
  HTTP_SOURCE_TIMEOUT_MS,
  GIT_CLONE_TIMEOUT_MS,
  GIT_CLONE_MAX_BYTES,
} from "./knowledge/ingest.js";
export {
  loadCollectionDocuments,
  collectionMaxItems,
  defaultNexusUrl,
  appCiteUrl,
  assertPinnedHost,
  HTTP_COLLECTION_TIMEOUT_MS,
  HTTP_COLLECTION_MAX_BYTES,
  COLLECTION_CONCURRENCY,
  COLLECTION_SOURCE_DEADLINE_MS,
  COLLECTION_MAX_ITEMS_DEFAULT,
  type CollectionItemDoc,
} from "./knowledge/pubky-collection.js";
// end knowledge
// brain
export {
  assertBrainEgressAllowed,
  BrainEgressError,
  createBrain,
  createHostedMoonshotBrain,
  createOllamaBrain,
  createOpenAICompatibleBrain,
  hostnameFromBaseUrl,
  isAllowedBrainHost,
  isLoopbackHost,
  DEFAULT_MAX_CONTEXT_TOKENS,
  MOONSHOT_BASE_URL,
  MOONSHOT_HOST,
  MOONSHOT_MAX_CONTEXT_TOKENS,
  OLLAMA_BASE_URL,
  OLLAMA_MAX_CONTEXT_TOKENS,
  type Brain,
  type BrainCapabilities,
  type BrainCreateOptions,
  type BrainId,
  type BrainSamplingDefaults,
  type CreateBrainOptions,
} from "./brain/index.js";
export type { ToolLoopGenerate, ToolLoopGenerateResult, ToolLoopModel } from "./brain/types.js";
// end brain

export { isValidTagLabel } from "./tags/policy.js";

// nlq
export * from "./nlq/index.js";
// end nlq
