import {
  classifyIntent as classifyIntentWithTables,
  toolsForIntent,
  FULL_TOOLS,
  NEXUS_READ,
  SCOUT_TOOLS,
  INTENTS,
  APP_POST_URI,
  WHAT_DID_I_MISS,
  type AllowedTool,
  type Intent,
  type IntentRegexTables,
} from "@pubky/bot-kit/nlq/intent";

export {
  toolsForIntent,
  FULL_TOOLS,
  NEXUS_READ,
  SCOUT_TOOLS,
  INTENTS,
  APP_POST_URI,
  WHAT_DID_I_MISS,
  type AllowedTool,
  type Intent,
  type IntentRegexTables,
};

import { INTENT_REGEX_TABLES } from "@pubky/bot-kit/nlq/intent-tables";
export * from "@pubky/bot-kit/nlq/intent-tables";

export function classifyIntent(opts: { text: string; authorIsBot: boolean; isSelf: boolean }): Intent {
  return classifyIntentWithTables(opts, INTENT_REGEX_TABLES);
}

export function intentGuidance(intent: Intent): string {
  switch (intent) {
    case "summarize":
      return "If the target is a thread/post, use get_thread/get_post_replies; if the target is the network or a time window, use get_emerging_topics/get_tag_landscape/get_what_changed.";
    case "explain_pubky":
      return "Prefer get_user/get_post plus Scout identity and topic tools; use get_emerging_topics when the question is about network activity.";
    case "research_pubky":
      return "Prefer Scout graph tools: get_emerging_topics, get_tag_landscape, get_what_changed, query_graph, get_identity_summary, get_relationship, recommend_follows, follow_path, trust_view, top_posts, mentions_of, profile_card. Trending/most liked/popular posts → top_posts (no likes in the graph). How am I connected → follow_path. 'In my network' claim counts → trust_view. Who mentioned me → mentions_of. Account snapshot → profile_card.";
    case "research_web":
      return "Prefer search_web for current external events; still use Scout/Nexus when the question is about Pubky network activity.";
    case "evidence_map":
      return "Call trust_view with asker set to the mention author for the claim's subject or topic. Report global and asker-graph claim counts with both labels; never a single verdict. If the asker's graph_count series is all zeros, say the follow graph is empty.";
    case "find":
      return "Prefer search_posts, search_posts_by_tag, search_users_by_name, and query_graph.";
    case "compare":
      return "Use get_relationship, get_debate_map, get_identity_summary, and get_post as needed; do not drop graph tools.";
    case "translate":
      return "Fetch the parent or quoted post with get_post or get_thread and translate that text. Do not drop tools from the catalog.";
    case "answer":
      return "Pick tools from the full catalog that match the ask; do not claim a capability is missing if the matching tool is listed.";
    default:
      return "";
  }
}

export const DECLINE_REPLY =
  "I can't help with that request. If you have a Pubky or public-thread question, ask again.";
