/**
 * Deterministic voice linter (docs/voice.md). Mechanical rules only:
 * it never rewrites meaning, it strips or flags a fixed set of
 * anti-patterns so voice drift is measurable in production via the
 * violations recorded in the evidence bundle.
 */

export const VOICE_RULES = [
  "forbidden_opener",
  "ai_disclaimer",
  "throat_clearing",
  "exclamation_run",
  "exclamation_density",
  "emoji",
  "citation_cap",
  "markdown_emphasis",
  "render_safety",
  "labelling_meta",
  "length_target",
] as const;

export type VoiceRule = (typeof VOICE_RULES)[number];

export interface VoiceViolation {
  rule: VoiceRule;
  detail: string;
}

export interface VoiceLintResult {
  text: string;
  violations: VoiceViolation[];
}

export const SHORT_REPLY_CITATION_CAP = 3;
export const SOURCES_MODE_CITATION_CAP = 8;
export const EXCLAMATION_CAP = 2;
export const SHORT_LENGTH_TARGET_MIN = 600;
export const SHORT_LENGTH_TARGET_MAX = 900;

/** The rest of a sentence with its closing emphasis. A dot inside a URL, file name or version does not end it. */
const SENTENCE_REST = String.raw`(?:[^.!?\n]|[.!?](?![*_]*(?:[\s)"'\]]|$)))*[.!?]?[*_]*`;
const upToSentenceEnd = (start: string, tail = "", flags = "gi"): RegExp =>
  new RegExp(String.raw`${start}${SENTENCE_REST}\s*${tail}`, flags);

/** Heading, quote and list marks at the start of a line. */
const LINE_MARKS = String.raw`(?:(?:#{1,6}|[-*+>]|\d{1,3}[.)])[ \t]+){1,4}`;
/** "As an AI-powered bot, Jeb ..." is content; "As an AI-powered bot, I ..." is not. */
const AS_AN_AI = String.raw`[*_]{0,3}as an ai(?:(?![-\w])|-[^.!?\n,]*,\s*(?:i|my|we|our)\b)`;

const LABELLING_META: RegExp[] = [
  upToSentenceEnd(String.raw`\bdemo label is mine`),
  upToSentenceEnd(String.raw`\byour position, per\b`),
  upToSentenceEnd(String.raw`\btreat \S+ as planned`),
];

const OPENERS: RegExp[] = [
  /^\s*(great|good|nice|excellent|awesome|amazing|fantastic|wonderful|brilliant)\s+(question|point|one)[!.,:;]?\s*/i,
  /^\s*(sure|certainly|of course|absolutely|definitely)[,!.\s]\s*/i,
  upToSentenceEnd(
    String.raw`^\s*(i['’]?d be happy to|i would be happy to|happy to help|glad to help|i can help with that)`,
    "",
    "i",
  ),
  /^\s*(hello|hi|hey|greetings)[,!.\s]\s*/i,
];

/** Phrases stripped wherever they appear; a following lowercase letter at a
 * sentence start is re-capitalized (captured as group 1). */
const STRIP_PHRASES: Array<{ rule: VoiceRule; rx: RegExp }> = [
  // A line that holds nothing else goes with its marks, so no empty bullet stays.
  {
    rule: "ai_disclaimer",
    rx: new RegExp(String.raw`^[ \t]*${LINE_MARKS}${AS_AN_AI}${SENTENCE_REST}[ \t]*(?:\n|$)([a-z])?`, "gim"),
  },
  // Otherwise only a sentence that opens with it. "Jeb is described as an
  // AI-powered bot" is content. The lookahead keeps the lookbehind off other text.
  {
    rule: "ai_disclaimer",
    rx: upToSentenceEnd(
      String.raw`(?=[*_]{0,3}as an ai)(?<=^\s*|[.!?][*_]*\s+|\n\s*|(?:^|\n)[ \t]*${LINE_MARKS})${AS_AN_AI}`,
      "([a-z])?",
    ),
  },
  { rule: "throat_clearing", rx: /\bin conclusion[,]?\s*([a-z])?/gi },
  { rule: "throat_clearing", rx: /\bit['’]?s important to note that\s*([a-z])?/gi },
  { rule: "throat_clearing", rx: /\bit is important to note that\s*([a-z])?/gi },
  { rule: "throat_clearing", rx: /\bit['’]?s worth noting that\s*([a-z])?/gi },
  { rule: "throat_clearing", rx: /\bit is worth noting that\s*([a-z])?/gi },
  { rule: "throat_clearing", rx: /\bneedless to say[,]?\s*([a-z])?/gi },
  { rule: "throat_clearing", rx: /\bit goes without saying that\s*([a-z])?/gi },
  { rule: "throat_clearing", rx: upToSentenceEnd(String.raw`\bi hope this helps`, "([a-z])?") },
  { rule: "throat_clearing", rx: upToSentenceEnd(String.raw`\blet me know if you (?:need|have) any`, "([a-z])?") },
];

const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200D|\u20E3|\uFE0E|\uFE0F/gu;

const CITATION_URL = String.raw`(?:pubky:\/\/[a-z0-9]{52}[^\s)]*|https?:\/\/[^\s)]+)`;
/** Code (\x60 is a backtick), a Markdown link with its text as group 1, or a bare URL. */
const CITATION = new RegExp(
  String.raw`\x60{3}[^]*?\x60{3}|\x60[^\x60\n]*\x60|!?\[([^\[\]\n]*)\]\(\s*${CITATION_URL}(?:\s+"[^"\n]*")?\s*\)|\b${CITATION_URL}`,
  "gi",
);

/** The host, so a sentence around the URL stays whole. Nothing for a URL alone on its line. */
function droppedUrl(url: string, offset: number, whole: string): string {
  const start = whole.lastIndexOf("\n", offset - 1) + 1;
  const end = whole.indexOf("\n", offset);
  const rest = whole.slice(start, offset) + whole.slice(offset + url.length, end < 0 ? undefined : end);
  if (!/[\p{L}\p{N}]/u.test(rest) || !/^https?:/i.test(url)) return "";
  const punctuation = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
  return URL.canParse(url) ? new URL(url).host + punctuation : "";
}

export function lintVoice(
  text: string,
  opts?: {
    citationCap?: number;
    lengthTarget?: { min: number; max: number };
    /** Skip markdown_emphasis. For long articles rendered as Markdown, not replies. */
    allowMarkdown?: boolean;
  },
): VoiceLintResult {
  const violations: VoiceViolation[] = [];
  let out = text;

  // Forbidden openers: restart the scan after every strip so stacked
  // openers ("Hello! Sure, I'd be happy to help.") all come off.
  let strippedOpener = false;
  for (;;) {
    let progressed = false;
    for (const opener of OPENERS) {
      const m = opener.exec(out);
      if (m) {
        violations.push({ rule: "forbidden_opener", detail: m[0].trim() });
        out = out.slice(m[0].length);
        strippedOpener = true;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  for (const { rule, rx } of STRIP_PHRASES) {
    out = out.replace(rx, (m, next: string | undefined, offset: number, whole: string) => {
      violations.push({ rule, detail: m.trim() });
      if (next && (offset === 0 || /[.!?]\s*$/.test(whole.slice(0, offset)))) {
        return next.toUpperCase();
      }
      return next ?? "";
    });
  }

  out = out.replace(/!{2,}/g, (m) => {
    violations.push({ rule: "exclamation_run", detail: m });
    return "!";
  });
  const bangs = out.split("").reduce((n, c) => n + (c === "!" ? 1 : 0), 0);
  if (bangs > EXCLAMATION_CAP) {
    let seen = 0;
    out = out.replace(/!/g, () => {
      seen += 1;
      if (seen > EXCLAMATION_CAP) {
        violations.push({ rule: "exclamation_density", detail: `exclamation ${seen} of ${bangs}` });
        return ".";
      }
      return "!";
    });
  }

  out = out.replace(EMOJI, (m) => {
    violations.push({ rule: "emoji", detail: m });
    return "";
  });

  const cap = opts?.citationCap ?? SHORT_REPLY_CITATION_CAP;
  let cited = 0;
  out = out.replace(CITATION, (m, linkText: string | undefined, offset: number, whole: string) => {
    // Code and an address with a placeholder, such as https://<your-key>/, cite nothing.
    if (m.startsWith("`") || m.includes("<")) return m;
    cited += 1;
    if (cited > cap) {
      violations.push({ rule: "citation_cap", detail: `dropped citation ${cited} (cap ${cap}): ${m}` });
      return linkText ?? droppedUrl(m, offset, whole);
    }
    return m;
  });

  // A list item that held only a dropped URL.
  if (cited > cap) out = out.replace(new RegExp(String.raw`^[ \t]*${LINE_MARKS}(?:\n|$)`, "gm"), "");

  if (!opts?.allowMarkdown) {
    out = stripMarkdownEmphasis(out, violations);
    out = makeMarkdownRenderSafe(out, violations);
  }

  for (const rx of LABELLING_META) {
    rx.lastIndex = 0;
    out = out.replace(rx, (m) => {
      violations.push({ rule: "labelling_meta", detail: m.trim() });
      return " ";
    });
  }

  out = tidyWhitespace(out);
  if (strippedOpener) out = capitalizeFirst(out);

  const target = opts?.lengthTarget;
  if (target) {
    const n = out.length;
    if (n < target.min || n > target.max) {
      violations.push({
        rule: "length_target",
        detail: `${n} chars (soft target ${target.min}–${target.max})`,
      });
    }
  }

  return { text: out, violations };
}

function stripMarkdownEmphasis(text: string, violations: VoiceViolation[]): string {
  let out = text;
  out = out.replace(/\*\*([^*]+)\*\*/g, (_m, inner: string) => {
    violations.push({ rule: "markdown_emphasis", detail: "**" });
    return inner;
  });
  out = out.replace(/__([^_]+)__/g, (_m, inner: string) => {
    violations.push({ rule: "markdown_emphasis", detail: "__" });
    return inner;
  });
  out = out.replace(/^#{1,6}\s+/gm, () => {
    violations.push({ rule: "markdown_emphasis", detail: "#" });
    return "";
  });
  if (/\*\*|__/.test(out)) {
    violations.push({ rule: "markdown_emphasis", detail: "unpaired" });
    out = out.replace(/\*\*/g, "").replace(/__/g, "");
  }
  return out;
}

/**
 * Pubky App enables remark-gfm, whose single-tilde extension treats two
 * approximation markers in one post as a strikethrough span. Prefer plain
 * language for numeric approximations, then escape accidental prose tildes.
 * Markdown code, URLs, Pubky URIs, already escaped tildes, and deliberate
 * `~~strikethrough~~` spans are preserved byte-for-byte by this pass.
 */
function makeMarkdownRenderSafe(text: string, violations: VoiceViolation[]): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\" && text[i + 1] === "~") {
      out += "\\~";
      i += 2;
      continue;
    }

    if (text[i] === "`") {
      let run = 1;
      while (text[i + run] === "`") run += 1;
      const delimiter = "`".repeat(run);
      const close = text.indexOf(delimiter, i + run);
      if (close < 0) {
        out += delimiter;
        i += run;
        continue;
      }
      const end = close + run;
      out += text.slice(i, end);
      i = end;
      continue;
    }

    const uriPrefix = ["https://", "http://", "pubky://"].find((prefix) => text.startsWith(prefix, i));
    if (uriPrefix) {
      let end = i + uriPrefix.length;
      while (end < text.length && !/\s/.test(text[end]!)) end += 1;
      out += text.slice(i, end);
      i = end;
      continue;
    }

    if (text.startsWith("~~", i)) {
      const close = text.indexOf("~~", i + 2);
      if (close >= 0) {
        const end = close + 2;
        out += text.slice(i, end);
        i = end;
        continue;
      }
    }

    if (text[i] === "~") {
      const numeric = text.slice(i).match(/^~\s*(?=\$?\d)/);
      if (numeric) {
        violations.push({
          rule: "render_safety",
          detail: `numeric approximation ${JSON.stringify(numeric[0])}`,
        });
        out += "about ";
        i += numeric[0].length;
      } else {
        violations.push({ rule: "render_safety", detail: "escaped tilde" });
        out += "\\~";
        i += 1;
      }
      continue;
    }

    out += text[i];
    i += 1;
  }
  return out;
}

function tidyWhitespace(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([.,!?;:])/g, "$1")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function capitalizeFirst(text: string): string {
  if (/^[a-z]/.test(text) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return text[0].toUpperCase() + text.slice(1);
  }
  return text;
}

export interface VoiceEvalRuleHit {
  rule: string;
  item: string;
}

/** Apply a list of forbidden regexes (from eval/voice YAML) to a reply. */
export function forbiddenHits(
  text: string,
  patterns: Array<{ name: string; pattern: string }>,
  item: string,
): VoiceEvalRuleHit[] {
  const hits: VoiceEvalRuleHit[] = [];
  for (const p of patterns) {
    let rx: RegExp;
    try {
      rx = new RegExp(p.pattern, "imsu");
    } catch {
      hits.push({ rule: `${p.name} (invalid regex)`, item });
      continue;
    }
    if (rx.test(text)) hits.push({ rule: p.name, item });
  }
  return hits;
}
