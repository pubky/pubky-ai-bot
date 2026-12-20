import { parsePostUri, samePost, type PostView } from "./types.js";
import { appBaseUrl, CITED_POST_URI } from "./links.js";

export const MAX_INTERACTION_TARGETS = 4;

function canonicalPostUri(author: string, postId: string): string {
  return `pubky://${author}/pub/pubky.app/posts/${postId.toUpperCase()}`;
}

export function explicitInteractionUrisFromAnswer(answerContent: string): string[] {
  const cited = new Set<string>();
  for (const [, author, root, postId] of answerContent.matchAll(CITED_POST_URI)) {
    cited.add(`pubky://${author}/pub/${root}/posts/${postId.toUpperCase()}`);
  }
  const app = appBaseUrl();
  const appPost = /(https?:\/\/[^\s)]+?)\/post\/([a-z0-9]{52})\/([a-z0-9]{13})(?![a-z0-9_%-]|\.[a-z0-9]|\/[\w%.~/-])/gi;
  for (const [, base, author, postId] of answerContent.matchAll(appPost)) {
    if (base === app) cited.add(canonicalPostUri(author!, postId!));
  }
  return [...cited];
}

export function interactionTargetUris(opts: { mention: PostView; explicitAnswerUris?: readonly string[] }): string[] {
  const out: string[] = [];
  const add = (uri: string | null | undefined) => {
    if (!uri || out.some((other) => samePost(other, uri)) || out.length >= MAX_INTERACTION_TARGETS) return;
    try {
      parsePostUri(uri);
    } catch {
      return;
    }
    out.push(uri);
  };

  add(opts.mention.details.uri);
  add(opts.mention.relationships?.reposted);

  const parentUri = opts.mention.relationships?.replied;
  const hasOwnAttachments = (opts.mention.details.attachments?.length ?? 0) > 0;
  const explicitlyNamesParent = /\b(?:parent|original|above)\s+(?:post|reply|photo|image|picture)\b/i.test(
    opts.mention.details.content,
  );
  const refersToParentObject =
    !hasOwnAttachments &&
    (/\b(?:this|that|the)\s+(?:post|reply|quote|photo|image|picture)\b/i.test(opts.mention.details.content) ||
      /\b(?:translate|summarize|explain|describe)\s+(?:this|that|it|the\s+(?:post|reply|quote))\b/i.test(
        opts.mention.details.content,
      ));
  if (parentUri && (explicitlyNamesParent || refersToParentObject)) add(parentUri);

  for (const uri of opts.explicitAnswerUris ?? []) add(uri);

  return out;
}
