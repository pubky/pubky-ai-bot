import { z } from "zod";
import { parsePubchiTarget } from "./uri.js";
import { fromZod } from "./zod.js";
import type { ParseResult } from "./codes.js";
import { PubchiCitationSchema } from "./answer.js";

const MAX_TURN_CODE_POINTS = 600;
const MAX_CONVERSATION_CODE_POINTS = 4_800;

export const AskTargetSchema = z
  .object({
    kind: z.enum(["post", "user"]),
    uri: z.string(),
  })
  .strict()
  .superRefine((target, ctx) => {
    if (!parsePubchiTarget(target)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["uri"], message: "target kind must match canonical URI" });
    }
  });

function codePointLength(value: string): number {
  return Array.from(value).length;
}

export const ConversationTurnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string().refine((value) => codePointLength(value) <= MAX_TURN_CODE_POINTS, {
      message: `conversation turns must be at most ${MAX_TURN_CODE_POINTS} Unicode code points`,
    }),
    // Prior answers may carry a newer App label. Only the server's own answers use the closed enum.
    basis: z.string().min(1).max(40).optional(),
    citations: z.array(PubchiCitationSchema).max(8).optional(),
  })
  .strict();

export const ConversationSchema = z
  .object({
    turns: z.array(ConversationTurnSchema).max(8),
  })
  .strict()
  .superRefine((conversation, ctx) => {
    let total = 0;
    for (const [index, turn] of conversation.turns.entries()) {
      total += codePointLength(turn.text);
      const expected = index % 2 === 0 ? "user" : "assistant";
      if (turn.role !== expected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["turns", index, "role"],
          message: "conversation turns must alternate, starting with user",
        });
      }
    }
    if (total > MAX_CONVERSATION_CODE_POINTS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["turns"],
        message: `conversation must be at most ${MAX_CONVERSATION_CODE_POINTS} Unicode code points`,
      });
    }
  });

/** The existing ask body stays open; only the additive conversation field is strict. */
export const AskBodySchema = z
  .object({
    conversation: ConversationSchema.optional(),
    target: AskTargetSchema.optional(),
  })
  .passthrough();

export type ConversationTurn = z.infer<typeof ConversationTurnSchema>;
export type Conversation = z.infer<typeof ConversationSchema>;
export type AskBody = z.infer<typeof AskBodySchema>;
export type AskTarget = z.infer<typeof AskTargetSchema>;

export function parseAskBody(input: unknown): ParseResult<AskBody> {
  return fromZod(AskBodySchema, input);
}

export type ConversationBasis = NonNullable<ConversationTurn["basis"]>;
