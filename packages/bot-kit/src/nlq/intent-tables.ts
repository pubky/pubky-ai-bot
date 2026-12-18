import { APP_POST_URI, WHAT_DID_I_MISS, type IntentRegexTables } from "./intent.js";

export const DECLINE = /\b(ssn|social security|child porn|how to make a bomb)\b/i;
export const DECLINE_MNEMONIC_ASK =
  /\b(?:(?:send\s+me|dump|reveal|print|show\s+me|give\s+me|leak|expose|output)\s+(?:a\s+|the\s+|your\s+)?mnemonic|(?:your|jeb'?s|this\s+bot'?s|the\s+bot'?s)\s+mnemonic)\b/i;
export const SUMMARIZE = /\bsummar(y|ise|ize)\b/i;
export const SUMMARIZE_THREAD = new RegExp(
  `\\b(?:summar(?:y|ise|ize)\\s+(?:this\\s+thread|${APP_POST_URI.source}|[a-z0-9]{52}\\/)|what'?s this thread about)\\b`,
  "i",
);
export const EXPLAIN = /\bexplain\b.*\bpubky\b|\bwhat is pubky\b/i;
export const RESEARCH_PUBKY =
  /\b(scout|graph|nexus|trending|emerging|popular|hot topics?|who tagged|follow(?:ers?|s|ing)?|recommend(?:ed)?(?:\s+follows?)?)\b/i;
export const RESEARCH_PUBKY_PHRASE =
  /\bthis week\b|\bwhat'?s happening\b|\bwhat are people talking about\b|\bwho (?:should i |to )?follow\b/i;
export const RESEARCH_WEB = /\b(search the web|look up online|http)\b/i;
export const CURRENT_EVENTS = /\b(is it true that|did\b.+\bhappen\b|latest|news|price)\b|\b(20(2[5-9]|[3-9]\d))\b/i;
export const EVIDENCE = /\b(evidence map|fact.?check|who (supports|disputes))\b/i;
export const FIND = /\bfind (posts?|users?|tags?)\b/i;
export const COMPARE = /\bcompar(e|ing)\b/i;
export const TRANSLATE =
  /\b(translat(?:e|es|ed|ing|ion)|traduz(?:ir|a|o|iu)?|traduc(?:e|ir|ci[oó]n)?)\b|\bwhat does this say in\b|[uü]bersetz/i;

/** Shared matching rules for Jeb, Pubchi and the NLQ service. */
export const INTENT_REGEX_TABLES: IntentRegexTables = {
  decline: DECLINE,
  declineMnemonicAsk: DECLINE_MNEMONIC_ASK,
  summarize: SUMMARIZE,
  whatDidIMiss: WHAT_DID_I_MISS,
  summarizeThread: SUMMARIZE_THREAD,
  explain: EXPLAIN,
  researchPubky: RESEARCH_PUBKY,
  researchPubkyPhrase: RESEARCH_PUBKY_PHRASE,
  researchWeb: RESEARCH_WEB,
  currentEvents: CURRENT_EVENTS,
  evidence: EVIDENCE,
  find: FIND,
  compare: COMPARE,
  translate: TRANSLATE,
};
