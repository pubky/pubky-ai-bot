import { z } from "zod";
import { Z32 } from "./types.js";

export const z32Schema = z.string().regex(Z32);

export const notificationSchema = z.object({
  timestamp: z.number(),
  body: z.record(z.string(), z.unknown()),
});

export const postViewSchema = z.object({
  details: z.object({
    content: z.string(),
    id: z.string(),
    indexed_at: z.number(),
    created_at: z.number().optional(),
    author: z32Schema,
    author_name: z.string().optional(),
    kind: z.string(),
    uri: z.string(),
    attachments: z.array(z.string()).nullable().optional(),
  }),
  relationships: z
    .object({
      replied: z.string().nullable().optional(),
      reposted: z.string().nullable().optional(),
      mentioned: z.array(z.string()).optional(),
    })
    .optional(),
  counts: z
    .object({
      tags: z.number().optional(),
      unique_tags: z.number().optional(),
      replies: z.number().optional(),
      reposts: z.number().optional(),
    })
    .optional(),
  tags: z
    .array(
      z.object({
        label: z.string(),
        taggers_count: z.number().optional(),
        taggers: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});

export const socialPostViewSchema = postViewSchema.extend({
  details: postViewSchema.shape.details.extend({ deleted: z.boolean().optional() }),
});

export const tagSearchHitSchema = z.object({
  post_key: z.string(),
  score: z.number().optional(),
});

export const userDetailsSchema = z.object({
  name: z.string(),
  bio: z.string().nullable().optional(),
  handle: z.string().optional(),
  id: z.string(),
});

export const socialUserDetailsSchema = userDetailsSchema.extend({ deleted: z.boolean().optional() });

export const userTagSchema = z.object({
  label: z.string(),
  taggers: z.array(z32Schema),
  taggers_count: z.number(),
  relationship: z.boolean(),
});

export const userTagsSchema = z.array(userTagSchema);

export const socialUserTagsSchema = z.array(
  userTagSchema
    .omit({ relationship: true })
    .extend({ tag_uri: z.string().nullable() })
    .transform(({ tag_uri, ...tag }) => ({ ...tag, relationship: tag_uri !== null })),
);

export const influencerSchema = z.object({
  details: z.object({
    name: z.string(),
    id: z32Schema,
  }),
  counts: z.object({
    followers: z.number().nonnegative(),
  }),
});

export const influencersSchema = z.array(influencerSchema);

export function assertAuthorId(id: string): string {
  if (!Z32.test(id)) throw new Error("invalid author id");
  return id;
}
