/**
 * Finds the links of a reply the way Pubky App renders them (CommonMark with
 * GFM autolinks) and takes away those over a cap. The text of a dropped link
 * stays readable. One pass over the text, so long or hostile input stays cheap.
 */

interface CitationLink {
  start: number;
  end: number;
  url: string;
  /** The text of `[text](url)` or the alternative text of an image. */
  text?: string;
  /** The label of a reference definition, `[label]: url`. */
  label?: string;
}

/** Longer destinations and titles are not links. This also keeps an unclosed `(` from rescanning the text. */
const MAX_DESTINATION = 2_048;
const CITED_URL = /^(?:https?:\/\/|www\.|pubky:\/\/)/i;
const BARE_URL = /(?:https?:\/\/|www\.)[^\s<]*|pubky:\/\/[a-z0-9]{52}[^\s<]*/iy;
const WWW_START = /[\s(*_[\]~]/;
const ANGLE_URL = /<((?:https?|pubky):\/\/[^\s<>]+)>/iy;
const DEFINITION = /[ \t]{0,3}\[([^\][\n]{1,200})\]:[ \t]*<?((?:https?|pubky):\/\/[^\s>]+)>?[^\n]*(?:\n|$)/iy;
/** Chinese and fullwidth punctuation ends a URL that has no space after it. */
const WIDE_PUNCTUATION = /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;
const TRAILING = new Set("!\"'.,:;?*_~]}’”»");
const WORD = /[\p{L}\p{N}]/u;

const FENCE = /^(?:[ \t>]|[-*+][ \t]|\d{1,3}[.)][ \t])*(`{3,}|~{3,})([^\n]*)$/;

/** A list item, quote or heading starts a block of its own, so a code span does not reach into it. */
const NEW_BLOCK = /^[ \t]*(?:[-*+>]|\d{1,9}[.)]|#{1,6})(?:[ \t]|$)/;

/** Maps the start of every code block and code span to its end. */
function codeRanges(source: string): Map<number, number> {
  const ranges = new Map<number, number>();
  let fence: { mark: string; start: number } | undefined;
  let paragraph = 0;
  let at = 0;
  for (const line of source.split("\n")) {
    const end = at + line.length;
    const [, mark = "", rest = ""] = FENCE.exec(line) ?? [];
    if (fence) {
      if (mark.startsWith(fence.mark) && rest.trim() === "") {
        ranges.set(fence.start, end);
        fence = undefined;
        paragraph = end;
      }
    } else if (mark && !(mark.startsWith("`") && rest.includes("`"))) {
      addCodeSpans(source, paragraph, at, ranges);
      fence = { mark, start: at };
    } else if (line.trim() === "") {
      addCodeSpans(source, paragraph, at, ranges);
      paragraph = end;
    } else if (NEW_BLOCK.test(line)) {
      addCodeSpans(source, paragraph, at, ranges);
      paragraph = at;
      // A heading also ends with its line.
      if (/^[ \t]*#/.test(line)) {
        addCodeSpans(source, at, end, ranges);
        paragraph = end;
      }
    }
    at = end + 1;
  }
  // An open block runs to the end.
  if (fence) ranges.set(fence.start, source.length);
  else addCodeSpans(source, paragraph, source.length, ranges);
  return ranges;
}

/** Pairs the backticks of one paragraph. A run without a partner of its length is text. */
function addCodeSpans(source: string, from: number, to: number, ranges: Map<number, number>): void {
  const runs = [...source.slice(from, to).matchAll(/\\?`+/g)].map((m) => {
    const escaped = m[0].startsWith("\\") ? 2 : 0;
    return { at: from + m.index + escaped, end: from + m.index + m[0].length };
  });
  const later = new Map<number, number>();
  for (const { at, end } of runs.reverse()) {
    const close = later.get(end - at);
    if (close !== undefined) ranges.set(at, close);
    later.set(end - at, end);
  }
}

/** Maps every `[` to its `]`, outside code and within one paragraph. */
function bracketPairs(source: string, code: Map<number, number>): Map<number, number> {
  const pairs = new Map<number, number>();
  let open: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const codeEnd = code.get(i);
    if (codeEnd !== undefined) i = codeEnd - 1;
    else if (source[i] === "\\") i += 1;
    else if (source[i] === "\n" && source[i + 1] === "\n") open = [];
    else if (source[i] === "[") open.push(i);
    else if (source[i] === "]") {
      const start = open.pop();
      if (start !== undefined) pairs.set(start, i);
    }
  }
  return pairs;
}

/** Reads `(url "title")` from the opening parenthesis. */
function destination(source: string, open: number): { url: string; end: number } | undefined {
  const limit = Math.min(source.length, open + MAX_DESTINATION);
  const skipSpace = (from: number) => {
    let at = from;
    while (at < limit && /\s/.test(source[at]!)) at += 1;
    return at;
  };
  let i = skipSpace(open + 1);
  let url: string;
  if (source[i] === "<") {
    const close = source.indexOf(">", i);
    if (close < 0 || close >= limit) return undefined;
    url = source.slice(i + 1, close);
    i = close + 1;
  } else {
    const start = i;
    for (let depth = 0; i < limit && !/\s/.test(source[i]!); i += 1) {
      if (source[i] === "\\") i += 1;
      else if (source[i] === "(") depth += 1;
      else if (source[i] === ")" && depth-- === 0) break;
    }
    url = source.slice(start, i);
  }
  i = skipSpace(i);
  const quote = { '"': '"', "'": "'", "(": ")" }[source[i] ?? ""];
  if (quote) {
    const close = source.indexOf(quote, i + 1);
    if (close < 0 || close >= limit) return undefined;
    i = skipSpace(close + 1);
  }
  return source[i] === ")" ? { url, end: i + 1 } : undefined;
}

/** The end of a bare URL, without the punctuation around it. */
function bareUrlEnd(source: string, start: number, matchEnd: number): number {
  const wide = source.slice(start, matchEnd).search(WIDE_PUNCTUATION);
  let end = wide < 0 ? matchEnd : start + wide;
  let unclosed = 0;
  for (let i = start; i < end; i += 1) unclosed += source[i] === "(" ? 1 : source[i] === ")" ? -1 : 0;
  while (end > start) {
    const last = source[end - 1]!;
    if (last === ")" && unclosed < 0) unclosed += 1;
    else if (!TRAILING.has(last)) break;
    end -= 1;
  }
  return end;
}

/** A host with a dot. `https://<your-key>/` and `http://localhost` are not links. */
function hostOf(url: string): string | undefined {
  const absolute = /^www\./i.test(url) ? `https://${url}` : url;
  if (!URL.canParse(absolute)) return undefined;
  const { host } = new URL(absolute);
  return host.includes(".") ? host : undefined;
}

function isLink(url: string): boolean {
  return /^pubky:/i.test(url) || hostOf(url) !== undefined;
}

export function findCitationLinks(source: string): CitationLink[] {
  const code = codeRanges(source);
  const pairs = bracketPairs(source, code);
  const links: CitationLink[] = [];
  const at = (pattern: RegExp, index: number) => {
    pattern.lastIndex = index;
    return pattern.exec(source);
  };
  let i = 0;
  while (i < source.length) {
    const codeEnd = code.get(i);
    if (codeEnd !== undefined) {
      i = codeEnd;
      continue;
    }
    const char = source[i]!;
    if (i === 0 || source[i - 1] === "\n") {
      const definition = at(DEFINITION, i);
      if (definition && isLink(definition[2]!)) {
        links.push({ start: i, end: i + definition[0].length, url: definition[2]!, label: definition[1]! });
        i += definition[0].length;
        continue;
      }
    }
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === "<") {
      const angle = at(ANGLE_URL, i);
      if (angle && isLink(angle[1]!)) {
        links.push({ start: i, end: i + angle[0].length, url: angle[1]! });
        i += angle[0].length;
        continue;
      }
    }
    if (char === "[") {
      const close = pairs.get(i);
      const target = close !== undefined && source[close + 1] === "(" ? destination(source, close + 1) : undefined;
      if (target && CITED_URL.test(target.url) && isLink(target.url)) {
        const start = source[i - 1] === "!" ? i - 1 : i;
        links.push({ start, end: target.end, url: target.url, text: source.slice(i + 1, close) });
        i = target.end;
        continue;
      }
    }
    if (
      /[hp]/i.test(char) ? !/[a-z]/i.test(source[i - 1] ?? "") : /w/i.test(char) && WWW_START.test(source[i - 1] ?? " ")
    ) {
      const bare = at(BARE_URL, i);
      if (bare) {
        const end = bareUrlEnd(source, i, i + bare[0].length);
        const url = source.slice(i, end);
        if (isLink(url)) links.push({ start: i, end, url });
        i = Math.max(end, i + 1);
        continue;
      }
    }
    i += 1;
  }
  return links;
}

/** What stays of a URL: the host, or the start of a public key. Neither is a link in the App. */
function shortName(url: string): string {
  if (/^pubky:/i.test(url)) return `${url.slice("pubky://".length, "pubky://".length + 8)}…`;
  return (hostOf(url) ?? "").replace(/^www\./, "");
}

/** The text of a dropped link, without links of its own. */
function plainText(link: CitationLink): string {
  const inner = link.text ?? "";
  let out = "";
  let last = 0;
  for (const nested of findCitationLinks(inner)) {
    out += inner.slice(last, nested.start) + plainText(nested);
    last = nested.end;
  }
  out += inner.slice(last);
  return out.trim() || shortName(link.url);
}

/** Keeps the first `cap` links. `lineMarks` matches heading, quote and list marks at the start of a line. */
export function capCitationLinks(
  source: string,
  cap: number,
  lineMarks: RegExp,
): { text: string; links: number; dropped: string[] } {
  const links = findCitationLinks(source);
  if (links.length <= cap) return { text: source, links: links.length, dropped: [] };

  // A line that holds only links loses the dropped ones without a trace.
  const lineOf: number[] = [];
  const linesWithWords = new Set<number>();
  let line = 0;
  let readTo = 0;
  const readWords = (end: number) => {
    for (const [index, part] of source.slice(readTo, end).split("\n").entries()) {
      const startsLine = index > 0 || readTo === 0;
      if (index > 0) line += 1;
      if (WORD.test(startsLine ? part.replace(lineMarks, "") : part)) linesWithWords.add(line);
    }
  };
  for (const link of links) {
    readWords(link.start);
    lineOf.push(line);
    if (link.text !== undefined) linesWithWords.add(line);
    line += source.slice(link.start, link.end).split("\n").length - 1;
    readTo = link.end;
  }
  readWords(source.length);

  const dropped = links.slice(cap);
  const labels = new Set<string>();
  let out = source.slice(0, dropped[0]!.start);
  for (const [index, link] of dropped.entries()) {
    const previous = links[cap + index - 1];
    const next = dropped[index + 1];
    if (link.label !== undefined) labels.add(link.label.toLowerCase());
    else if (link.text !== undefined) out += plainText(link);
    else {
      // In a row of URLs the first ones already say where to look.
      const inRow = previous?.text === undefined && previous && source.slice(previous.end, link.start).trim() === "";
      if (!inRow && linesWithWords.has(lineOf[cap + index]!)) out += shortName(link.url);
    }
    out += source.slice(link.end, next?.start ?? source.length);
  }
  if (labels.size > 0) {
    out = out.replace(/\[([^\][\n]{1,500})\]\[([^\][\n]{0,200})\]/g, (whole, text: string, label: string) =>
      labels.has((label || text).toLowerCase()) ? text : whole,
    );
  }
  return { text: out, links: links.length, dropped: dropped.map((link) => source.slice(link.start, link.end)) };
}
