import { z } from "zod";
import { err, ok, type ParseResult } from "./codes.js";
import { scanForbiddenPublicState } from "./forbidden.js";
import { validateOwnedDocumentSize } from "./owned-document.js";
import { fromZod, zPubky, zUnix, zVersion1 } from "./zod.js";

const topicLabel = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((value) => !/^\S+(?:\s+\S+){11}$/.test(value), { message: "SCHEMA_INVALID" });

const topicSchema = z.object({ label: topicLabel, weight: z.number().int().min(1).max(5) }).strict();

export type PubchiBrainProviderId = "moonshot" | "openai-compatible" | "ollama";
export type PubchiBrainExecution = "synonym-hosted" | "self-hosted";

/** Pairing from product plan §7: moonshot is hosted; openai-compatible/ollama are self-hosted. */
export function refinePubchiBrainDescriptor(
  brain: {
    execution: PubchiBrainExecution;
    provider_id: PubchiBrainProviderId;
    endpoint: string | null;
  },
  context: z.RefinementCtx,
): void {
  if (brain.execution === "synonym-hosted" && brain.endpoint !== null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["endpoint"], message: "SCHEMA_INVALID" });
  }
  if (brain.execution === "self-hosted" && (brain.endpoint === null || !/^https?:\/\//.test(brain.endpoint))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["endpoint"], message: "SCHEMA_INVALID" });
  }
  if (brain.provider_id === "moonshot" && brain.execution !== "synonym-hosted") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["execution"], message: "SCHEMA_INVALID" });
  }
  if (brain.provider_id !== "moonshot" && brain.execution !== "self-hosted") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["execution"], message: "SCHEMA_INVALID" });
  }
  if (brain.endpoint !== null) {
    try {
      const url = new URL(brain.endpoint);
      if (url.username || url.password) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["endpoint"], message: "SCHEMA_INVALID" });
      }
    } catch {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["endpoint"], message: "SCHEMA_INVALID" });
    }
  }
}

export const PubchiConfigBrainV1Schema = z
  .object({
    adapter: z.literal("vercel-ai"),
    execution: z.enum(["synonym-hosted", "self-hosted"]),
    provider_id: z.enum(["moonshot", "openai-compatible", "ollama"]),
    model_id: z.string().trim().min(1).max(64),
    endpoint: z
      .string()
      .refine((value) => URL.canParse(value))
      .nullable(),
    send_public_graph_context: z.boolean(),
    send_public_web_context: z.boolean(),
  })
  .strict()
  .superRefine(refinePubchiBrainDescriptor);

export const PubchiConfigV1Schema = z
  .object({
    schema: z.literal("pubchi-config"),
    version: zVersion1,
    bot: zPubky,
    owner: zPubky,
    updated_at: zUnix,
    display_name: z.string().trim().min(1).max(40),
    tier: z.enum(["read-only", "assisted", "autonomous"]),
    language: z.string().regex(/^[A-Za-z]{2,8}$/),
    summary: z
      .object({
        length: z.enum(["short", "medium", "long"]),
        include_sources: z.boolean(),
        include_disagreement: z.boolean(),
      })
      .strict(),
    interests: z
      .object({
        topics: z.array(topicSchema).max(20),
        excluded_topics: z.array(topicLabel).max(20),
      })
      .strict(),
    proactive: z
      .object({
        enabled: z.boolean(),
        max_suggestions_per_day: z.number().int().min(0).max(10),
        quiet_hours_utc: z
          .object({ start: z.number().int().min(0).max(23), end: z.number().int().min(0).max(23) })
          .strict(),
      })
      .strict(),
    follower_history_opt_in: z.boolean(),
    brain: PubchiConfigBrainV1Schema,
    ext: z.record(z.string(), z.unknown()).optional(),
  })
  .catchall(z.unknown());

export type PubchiConfigV1 = z.infer<typeof PubchiConfigV1Schema>;

export function parsePubchiConfigV1(input: unknown): ParseResult<PubchiConfigV1> {
  const size = validateOwnedDocumentSize(input);
  if (!size.ok) return size;
  const forbidden = scanForbiddenPublicState(input);
  if (!forbidden.ok) return err(forbidden.code);
  const result = fromZod(PubchiConfigV1Schema, input);
  return result.ok ? ok(result.value) : err(result.code);
}
