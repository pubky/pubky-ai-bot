import type { ModelMessage, ToolSet, JSONValue } from "ai";

type ModelUsage = {
  totalTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
};

export type ToolLoopGenerateResult = {
  text: string;
  toolCalls?: Array<{ toolName: string; args: unknown }>;
  toolResults?: unknown[];
  finishReason?: string;
  usage?: ModelUsage;
  /** Only the fallback attempt, when a lost primary makes the combined usage unknown. */
  fallbackUsage?: ModelUsage;
  response: { messages: ModelMessage[] };
};

export type ToolLoopGenerate = (args: {
  messages: ModelMessage[];
  tools?: ToolSet;
  temperature: number;
  abortSignal: AbortSignal;
  maxOutputTokens?: number;
  providerOptions?: Record<string, Record<string, JSONValue>>;
  /**
   * Model routes only: answer from the primary model alone for the whole
   * caller deadline, with no mid-call switch to the fallback model. Brains
   * without a fallback route ignore it.
   */
  primaryOnly?: boolean;
  /**
   * Model routes only: skip the primary model. For a retry after the primary
   * already used its share of the deadline. Brains without a fallback route
   * ignore it.
   */
  fallbackOnly?: boolean;
  /** Called when the provider may have spent tokens, before decoding or executing tools. */
  onPossibleSpend?: () => void;
}) => Promise<ToolLoopGenerateResult>;

export type ToolLoopModel = {
  generate: ToolLoopGenerate;
  temperature: number;
};

/** Phase 0 brain ids. No OpenAI/Anthropic/Groq adapters. */
export type BrainId = "moonshot" | "openai-compatible" | "ollama";

export type BrainSamplingDefaults = {
  temperature: number;
};

/**
 * Negotiation/capabilities descriptor. Phase 0 is the ToolLoopModel seam
 * plus this record. Fuller BrainInput/BrainOutput schemas are Phase 1.
 */
export type BrainCapabilities = {
  name: string;
  providerId: string;
  supportsTools: boolean;
  supportsImages: boolean;
  maxContextTokens: number;
  samplingDefaults: BrainSamplingDefaults;
};

/**
 * Stateless inference adapter. No memory, no per-tenant state, no
 * loadThread/saveThread/remember. A failure is an error the caller sees;
 * nothing in this package falls back to another brain.
 */
export type Brain = ToolLoopModel & {
  readonly capabilities: BrainCapabilities;
  readonly generate: ToolLoopGenerate;
  readonly temperature: number;
};

export type BrainCreateOptions = {
  model: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  /** When true, non-allowlisted hosts log a warning instead of throwing. */
  egressDangerous?: boolean;
  maxContextTokens?: number;
  /** Explicit capability declaration; generic and local adapters default false. */
  supportsImages?: boolean;
};
