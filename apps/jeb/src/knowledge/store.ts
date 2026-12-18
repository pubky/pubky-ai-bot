import type pg from "pg";
import {
  KnowledgeStore as KitKnowledgeStore,
  isHistoricalQuery as kitIsHistoricalQuery,
  SUSPECT_SCORE_FACTOR,
  type ExplainHit,
} from "@pubky/bot-kit/knowledge/store";
import { HISTORICAL_CUES, PUBKY_RETRIEVAL_CONFIG } from "@pubky/bot-kit/knowledge/pubky-retrieval";

export { SUSPECT_SCORE_FACTOR, type ExplainHit };
export { HISTORICAL_CUES };

export class KnowledgeStore extends KitKnowledgeStore {
  constructor(pool: pg.Pool) {
    super(pool, PUBKY_RETRIEVAL_CONFIG);
  }
}

export function isHistoricalQuery(query: string): boolean {
  return kitIsHistoricalQuery(query, HISTORICAL_CUES);
}
