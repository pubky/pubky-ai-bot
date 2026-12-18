import { tryParsePostUri } from "../../bot-kit/types.js";

/** Sentinel `approved_by` for artifact tags on posts Jeb already answered. SQL CHECK still requires nonempty. */
export const AUTO_ARTIFACT_APPROVER = "jeb-answered";
export const AUTO_INTERACTION_APPROVER_PREFIX = "jeb-interaction:";

export function interactionArtifactApprover(mentionUri: string): string {
  return `${AUTO_INTERACTION_APPROVER_PREFIX}${mentionUri}`;
}

export function autoArtifactSourceMention(approvedBy: string, targetUri: string): string | null {
  const value = approvedBy.trim();
  if (value === AUTO_ARTIFACT_APPROVER) return targetUri;
  if (!value.startsWith(AUTO_INTERACTION_APPROVER_PREFIX)) return null;
  const source = value.slice(AUTO_INTERACTION_APPROVER_PREFIX.length);
  return tryParsePostUri(source) ? source : null;
}

export function isAutoArtifactApprover(approvedBy: string): boolean {
  const value = approvedBy.trim();
  return value === AUTO_ARTIFACT_APPROVER || value.startsWith(AUTO_INTERACTION_APPROVER_PREFIX);
}
