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
const BARE_URL = /(?:https?:\/\/|www\.)[^\s<|]*|pubky:\/\/[a-z0-9]{52}[^\s<|]*/iy;
const WWW_START = /[\s(*_[\]~]/;
const ANGLE_URL = /<((?:https?|pubky):\/\/[^\s<>]+)>/iy;
/** A reference definition holds nothing but the address and a title. With more text, or as a footnote, it is prose. */
const DEFINITION =
  /\[(?!\^)([^\][\n]{1,200})\]:[ \t]*<?((?:https?|pubky):\/\/[^\s<>]+)>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*(?=\n|$)/iy;
const HTML_TAG = /<\/?[a-z][^<>]*>/iy;
/** Quote, list and space marks before the text of a line. */
const ONLY_MARKS = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*$/;
/** What stands between the links of a list. */
const SEPARATORS = /[ \t,;|·•]*$/;
/** Chinese and fullwidth punctuation ends a URL that has no space after it. */
const WIDE_PUNCTUATION = /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;
const TRAILING = new Set("!\"'.,:;?*_~]}’”»");
const WORD = /[\p{L}\p{N}]/u;

const FENCE = /^(?:[ \t>]|[-*+][ \t]|\d{1,3}[.)][ \t])*(`{3,}|~{3,})([^\n]*)$/;

const quoteDepth = (line: string) => /^[ \t>]*/.exec(line)![0].split(">").length - 1;

/** A list item, quote, heading or footnote starts a block of its own, so a code span does not reach into it. */
const NEW_BLOCK = /^[ \t]*(?:(?:[-*+>]|\d{1,9}[.)]|#{1,6})(?:[ \t]|$)|\[\^[^\]\n]{1,200}\]:)/;

/** Maps the start of every code block and code span to its end. */
function codeRanges(source: string): Map<number, number> {
  const ranges = new Map<number, number>();
  let fence: { mark: string; start: number; quotes: number; column: number } | undefined;
  let paragraph = 0;
  let at = 0;
  for (const line of source.split("\n")) {
    const end = at + line.length;
    const [, mark = "", rest = ""] = FENCE.exec(line) ?? [];
    if (fence && line.trim() !== "") {
      // The end of its quote or list item also ends an open block.
      const outside = quoteDepth(line) < fence.quotes || line.length - line.trimStart().length < fence.column;
      if (outside) {
        ranges.set(fence.start, at - 1);
        fence = undefined;
        paragraph = at;
      }
    }
    if (fence) {
      if (mark.startsWith(fence.mark) && rest.trim() === "") {
        ranges.set(fence.start, end);
        fence = undefined;
        paragraph = end;
      }
    } else if (mark && !(mark.startsWith("`") && rest.includes("`"))) {
      addCodeSpans(source, paragraph, at, ranges);
      const before = line.slice(0, line.indexOf(mark));
      fence = { mark, start: at, quotes: quoteDepth(before), column: /[-*+.)]/.test(before) ? before.length : 0 };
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

/** The host as written, so an international name stays readable. */
function hostOf(url: string): string | undefined {
  if (!URL.canParse(/^www\./i.test(url) ? `https://${url}` : url)) return undefined;
  return /^(?:https?:\/\/)?(?:[^/?#@]*@)?([^/?#]+)/i.exec(url)?.[1];
}

function isLink(url: string): boolean {
  if (/^www\./i.test(url)) return /^www\.[^.]+\.[^.]/i.test(url);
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
    if (char === "[" && ONLY_MARKS.test(source.slice(Math.max(source.lastIndexOf("\n", i - 1) + 1, i - 40), i))) {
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
      // An address in an attribute is not a link of its own.
      const tag = at(HTML_TAG, i);
      if (tag) {
        i += tag[0].length;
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
        // `https://blog.<your-key>/` is an example, not an address.
        const isExample = source[i + bare[0].length] === "<" && !(hostOf(url) ?? "").includes(".");
        if (isLink(url) && !isExample) links.push({ start: i, end, url });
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
  return (hostOf(url) ?? "").replace(/^www\./i, "");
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

/** Turns `[text][label]` into its text where the label lost its definition. Code stays as it is. */
function unlinkReferences(source: string, labels: Set<string>): string {
  const code = [...codeRanges(source)].sort(([a], [b]) => a - b);
  const prose = (text: string) =>
    text.replace(/\[([^\][\n]{1,500})\]\[([^\][\n]{0,200})\]/g, (whole, words: string, label: string) =>
      labels.has((label || words).toLowerCase()) ? words : whole,
    );
  let out = "";
  let last = 0;
  for (const [start, end] of code) {
    if (start < last) continue;
    out += prose(source.slice(last, start)) + source.slice(start, end);
    last = end;
  }
  return out + prose(source.slice(last));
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
    let after = link.end;
    if (link.label !== undefined) labels.add(link.label.toLowerCase());
    else if (link.text !== undefined) out += plainText(link);
    else {
      // In a list of URLs the first ones already say where to look.
      const gap = previous?.text === undefined && previous ? source.slice(previous.end, link.start) : undefined;
      const inList = gap !== undefined && SEPARATORS.exec(gap)![0].length === gap.length;
      if (!inList && linesWithWords.has(lineOf[cap + index]!)) out += shortName(link.url);
      else {
        if (inList) out = out.replace(SEPARATORS, "");
        // Emphasis around nothing would stay as bare marks.
        const marks = /(?:\*{1,3}|_{1,3})$/.exec(out)?.[0];
        if (marks && source.startsWith(marks, link.end)) {
          out = out.slice(0, -marks.length);
          after += marks.length;
        }
      }
    }
    out += source.slice(after, next?.start ?? source.length);
  }
  if (labels.size > 0) out = unlinkReferences(out, labels);
  return { text: out, links: links.length, dropped: dropped.map((link) => source.slice(link.start, link.end)) };
}
