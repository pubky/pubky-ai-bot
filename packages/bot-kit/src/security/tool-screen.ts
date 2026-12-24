import { normalizeForScan } from "../text-normalize.js";
import { InjectionDetector } from "./injection-detector.js";
import { redactSecrets } from "./secret-scrub.js";

/** Per-string-field cap applied to tool results before they re-enter the model context. */
export const TOOL_RESULT_STRING_CAP = 10_000;
/**
 * How far past the cap screening reads, so a secret or instruction of up to this
 * many characters that the cap would split is still seen whole. Longer spans
 * (a split hex key padded with separators, a mnemonic with long gaps) can still
 * be cut. Screening the whole string is not an option: the detector's patterns
 * are quadratic on long runs of one character.
 */
export const TOOL_RESULT_SCREEN_LOOKAHEAD = 512;
const TRUNCATED_SUFFIX = "...[truncated]";
/** Total serialized JSON cap for one tool result (after per-string screening). */
export const TOOL_RESULT_TOTAL_CAP = 24_000;
export const TOOL_RESULT_TOTAL_TRUNCATION_MARKER = "[truncated: tool result exceeded cap]";

export interface ScreenFlag {
  tool?: string;
  path: string;
  patterns: string[];
  truncated: boolean;
}

export interface ScreenedResult {
  value: unknown;
  flags: ScreenFlag[];
}

/**
 * Screens an untrusted tool result before it is handed back to the model.
 * Every string field is run through the injection detector (detected
 * instruction patterns are replaced with the sanitized form) and the secret
 * scrubber (secret-shaped spans are replaced with "[redacted]"), then capped
 * at `cap` chars, so a poisoned post/page cannot smuggle a fake key into
 * context. Each detection is returned as a flag so the caller can
 * record it in the evidence bundle. Tool output is data, never instructions.
 */
export function screenToolResult(
  detector: InjectionDetector,
  value: unknown,
  opts?: { cap?: number; tool?: string; sanitize?: boolean },
): ScreenedResult {
  const cap = opts?.cap ?? TOOL_RESULT_STRING_CAP;
  const tool = opts?.tool;
  const flags: ScreenFlag[] = [];

  const walk = (v: unknown, path: string): unknown => {
    if (typeof v === "string") {
      const r = screenToolString(detector, v, { cap, sanitize: opts?.sanitize });
      if (r.patterns.length || r.truncated) {
        flags.push({ tool, path, patterns: r.patterns, truncated: r.truncated });
      }
      return r.truncated ? `${r.text}${TRUNCATED_SUFFIX}` : r.text;
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${path}[${i}]`));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = walk(x, path ? `${path}.${k}` : k);
      }
      return out;
    }
    return v;
  };

  return capSerializedSize(walk(value, ""), flags, TOOL_RESULT_TOTAL_CAP);
}

/**
 * Screens one untrusted string as `screenToolResult` does, without the
 * truncation suffix. A string that would be longer than `cap` comes back as at
 * most `cap` characters with `truncated` set.
 *
 * Screening comes first and the cut after, since a cut made first can leave
 * the head of a token where no rule matches it. See `cutScreened`.
 */
export function screenToolString(
  detector: InjectionDetector,
  value: string,
  opts?: { cap?: number; sanitize?: boolean },
): { text: string; patterns: string[]; truncated: boolean } {
  const cap = opts?.cap ?? TOOL_RESULT_STRING_CAP;
  const sanitize = opts?.sanitize ?? true;
  if (value.length <= cap) {
    const r = screenString(detector, value, sanitize);
    // Sanitizing can lengthen a text (`[USER]` becomes `[filtered]`).
    if (r.text.length <= cap) return { text: r.text, patterns: r.patterns, truncated: false };
  }
  return cutScreened(detector, value, cap, sanitize);
}

/**
 * Cuts a screened string to `cap` without splitting a token across the cut.
 * Two texts are screened the same way: a window that runs
 * `TOOL_RESULT_SCREEN_LOOKAHEAD` characters past the cap, so a token across the
 * cap is seen whole, and the first `cap` characters alone. The kept text is
 * their common prefix, screened once more because the cut can complete a match
 * that needs a boundary after it. Both texts are normalized for scanning first
 * and the detector does not apply its own length cut, so they differ only
 * where screening treated them differently.
 */
function cutScreened(
  detector: InjectionDetector,
  raw: string,
  cap: number,
  sanitize: boolean,
): { text: string; patterns: string[]; truncated: boolean } {
  const value = normalizeForScan(raw);
  const window = screenString(detector, value.slice(0, cap + TOOL_RESULT_SCREEN_LOOKAHEAD), sanitize, undefined, true);
  const head = screenString(detector, value.slice(0, cap), sanitize, window.detected, true);
  const a = window.text;
  const b = head.text;
  const max = Math.min(cap, a.length, b.length);
  let keep = 0;
  while (keep < max && a.charCodeAt(keep) === b.charCodeAt(keep)) keep += 1;
  let kept = screenString(detector, a.slice(0, keep), sanitize, window.detected, true);
  // Sanitizing the kept text can lengthen it (a boundary marker that the cut
  // completed becomes `[filtered]`); keep less until it fits.
  while (kept.text.length > cap && keep > 0) {
    keep = Math.max(0, keep - (kept.text.length - cap));
    kept = screenString(detector, a.slice(0, keep), sanitize, window.detected, true);
  }
  return {
    text: kept.text,
    patterns: [...new Set([...window.patterns, ...head.patterns, ...kept.patterns])],
    // Text past the window is dropped even when sanitizing shortened the window to fit.
    truncated: keep < a.length || value.length > cap + TOOL_RESULT_SCREEN_LOOKAHEAD,
  };
}

interface ScreenedString {
  text: string;
  patterns: string[];
  detected: boolean;
}

/**
 * Redacts secrets, sanitizes detected injections, then redacts again. The
 * second pass catches a secret that only takes shape once the detector folds
 * confusable letters. The detector's own length cut is lifted: callers cut the
 * screened text themselves. `detected`, when given, replaces the detector's own
 * decision, so a text cut from a screened one is rewritten the same way.
 * `normalized` keeps the scrubber's normalization even when it finds nothing,
 * so two texts screened for comparison are normalized alike.
 */
function screenString(
  detector: InjectionDetector,
  value: string,
  sanitize: boolean,
  detected?: boolean,
  normalized = false,
): ScreenedString {
  let text = value;
  const secrets = new Set<string>();
  const redact = () => {
    const r = redactSecrets(text);
    if (normalized) text = r.text;
    if (!r.hits.length) return;
    text = r.text;
    for (const h of r.hits) secrets.add(`secret:${h.rule}`);
  };
  redact();
  let patterns: string[] = [];
  if (detected === undefined) {
    const d = detector.detect(text, undefined, { sanitize, maxChars: Infinity });
    patterns = d.patterns;
    detected = d.detected;
    if (d.detected) text = d.sanitized;
  } else if (detected) {
    text = detector.sanitizeAsDetected(text, { sanitize, maxChars: Infinity }).sanitized;
  }
  if (detected) redact();
  return { text, patterns: [...patterns, ...secrets], detected };
}

function truncateArraysStructurally(value: unknown, cap: number): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const candidate = [...out, item, TOOL_RESULT_TOTAL_TRUNCATION_MARKER];
      if (JSON.stringify(candidate).length > cap) break;
      out.push(item);
    }
    const finalArr = [...out, TOOL_RESULT_TOTAL_TRUNCATION_MARKER];
    return JSON.stringify(finalArr).length <= cap ? finalArr : null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const arrayKeys = Object.keys(record).filter((k) => Array.isArray(record[k]) && (record[k] as unknown[]).length > 0);
  if (arrayKeys.length === 0) return null;

  const clone: Record<string, unknown> = {
    ...record,
    truncated: true,
    truncation_note: TOOL_RESULT_TOTAL_TRUNCATION_MARKER,
  };
  for (const key of arrayKeys) {
    clone[key] = [...(record[key] as unknown[])];
  }
  while (JSON.stringify(clone).length > cap) {
    let largestKey: string | null = null;
    let largestLen = 0;
    for (const key of arrayKeys) {
      const arr = clone[key] as unknown[];
      if (arr.length > largestLen) {
        largestLen = arr.length;
        largestKey = key;
      }
    }
    if (!largestKey || largestLen === 0) break;
    const arr = clone[largestKey] as unknown[];
    const step = Math.max(1, Math.floor(arr.length / 4));
    arr.splice(arr.length - step, step);
  }
  return JSON.stringify(clone).length <= cap ? clone : null;
}

function capSerializedSize(value: unknown, flags: ScreenFlag[], cap: number): ScreenedResult {
  const json = JSON.stringify(value);
  if (json.length <= cap) return { value, flags };
  flags.push({ path: "$", patterns: [], truncated: true });
  const structural = truncateArraysStructurally(value, cap);
  if (structural !== null) return { value: structural, flags };
  const cut = Math.max(0, cap - TOOL_RESULT_TOTAL_TRUNCATION_MARKER.length - 1);
  const preview = `${json.slice(0, cut)}\n${TOOL_RESULT_TOTAL_TRUNCATION_MARKER}`;
  return { value: preview, flags };
}
