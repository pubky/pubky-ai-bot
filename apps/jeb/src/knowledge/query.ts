import { embeddingQuery as kitEmbeddingQuery, extraTsquery as kitExtraTsquery } from "@pubky/bot-kit/knowledge/query";
import { PUBKY_QUERY_EXPANSION } from "@pubky/bot-kit/knowledge/pubky-retrieval";

export {
  PUBKY_ALIAS_GROUPS,
  PUBKY_PRODUCT_CUES,
  PUBKY_QUERY_EXPANSION,
} from "@pubky/bot-kit/knowledge/pubky-retrieval";

export function extraTsquery(question: string): string {
  return kitExtraTsquery(question, PUBKY_QUERY_EXPANSION);
}

export function embeddingQuery(question: string): string {
  return kitEmbeddingQuery(question, PUBKY_QUERY_EXPANSION);
}
