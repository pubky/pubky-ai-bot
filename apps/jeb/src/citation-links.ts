/**
 * Caps the links of a reply. Pubky App renders replies with remark-gfm, so this
 * reads them with the same parser and counts what the reader sees: every link
 * and every use of a reference. The words of a dropped link stay.
 */

import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { visit } from "unist-util-visit";

type Tree = ReturnType<typeof fromMarkdown>;
type Nodes = Tree | Tree["children"][number];

interface CitationLink {
  start: number;
  end: number;
  /** What to change when the link is dropped. */
  edits: Array<{ start: number; end: number; text: string }>;
}

const CITED = /^(?:https?:|www\.|pubky:)/i;
/** The marks of a scheme, also escaped or encoded, because the App links those as well. */
const COLON = String.raw`(?:\\?:|&(?:#58|#x3a|colon);)`;
const SLASH = String.raw`(?:\\?/|&(?:#47|#x2f|sol);)`;
const DOT = String.raw`(?:\\?\.|&(?:#46|#x2e|period);)`;
/** An address in plain text. Raw `pubky://` is not one, because the App does not link it. */
const ADDRESS = new RegExp(
  String.raw`(?<![a-z])(?:(?:https?${COLON}${SLASH}{2}|www${DOT})([^\s<>|]*[^\s<>|!"'.,:;?*_~\])}])|www${DOT}+)`,
  "gi",
);
const WIDE_PUNCTUATION = /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;
/**
 * The parser takes quadratic time or runs out of stack on a hundred nested quotes or lists, a thousand punctuation
 * marks in a row, or a very long paragraph. No reply looks like that, so such text loses its addresses.
 */
const NESTED_LINE = /^[ \t]*(?:>[ \t]*|(?:[*+-]|\d{1,9}[.)])[ \t]+|\[\^[^\]\s]{1,99}\]:[ \t]*){100}/m;
const PUNCTUATION_RUN = /(?:&\w{1,31};|[!-/:-@[-`{-~]){1000}/;
const MAX_PARAGRAPH = 10_000;
const isHostile = (source: string) =>
  NESTED_LINE.test(source) ||
  PUNCTUATION_RUN.test(source) ||
  source.split(/\n[ \t>]*\n/).some((paragraph) => paragraph.length > MAX_PARAGRAPH);

/** An address as text. The App links only what starts with one of these, and a mark such as `/_/` would format it. */
const unlinked = (address: string) =>
  address.replace(/(?<![a-z])(?:https?:\/*|www\.)/gi, "").replace(/(?<!\\)[*~]|(?<![\p{L}\p{N}\\])_/gu, "\\$&");

const rangeOf = ({ position }: Nodes) => ({ start: position?.start.offset ?? 0, end: position?.end.offset ?? 0 });

/** The addresses of plain text that starts at `offset` of the source. */
const addressesIn = (text: string, offset = 0): CitationLink[] =>
  [...text.matchAll(ADDRESS)].map(({ index, 0: address, 1: rest = "www" }) => {
    const [start, end] = [offset + index, offset + index + address.length];
    return { start, end, edits: [{ start, end, text: unlinked(rest) }] };
  });

/** Every link in reading order. An image counts too. */
function findCitationLinks(source: string): CitationLink[] {
  // Without its transforms, which turn addresses in plain text into links that have no position.
  const mdastExtensions = gfmFromMarkdown().map((extension) => ({ ...extension, transforms: [] }));
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions });
  const definitions = new Map<string, string>();
  visit(tree, "definition", ({ identifier, url }) => {
    if (!definitions.has(identifier)) definitions.set(identifier, url);
  });

  const links: CitationLink[] = [];
  const add = (node: Nodes, url: string | undefined, words = "") => {
    if (!url || !CITED.test(url)) return;
    const { start, end } = rangeOf(node);
    const written = source.slice(start, end);
    const bare = !/^[[!]/.test(written);
    const inside = "children" in node ? node.children.map(rangeOf) : [];
    let edits = [
      { start, end: inside[0]?.start ?? end, text: words },
      { start: inside.at(-1)?.end ?? end, end, text: "" },
    ];
    if (bare) {
      // The parser reads on after Chinese punctuation, but the address ends there. A lone `www.` links without its dot.
      const dots = /^www$/i.test(written) ? /^\.*/.exec(source.slice(end, end + 1_000))![0] : "";
      const address = written.split(WIDE_PUNCTUATION, 1)[0]! + dots;
      edits = [{ start, end: start + address.length, text: unlinked(address.replace(/^<|>$/g, "")) || "www" }];
    } else if (/^\[\d{1,3}\]/.test(written) || (node.type === "linkReference" && node.referenceType === "shortcut")) {
      // `[4]` stays a mark: `(4)`.
      const words = inside.at(-1)?.end ?? end - 1;
      edits = [
        { start, end: start + 1, text: "(" },
        { start: words, end, text: ")" },
      ];
    }
    links.push({ start, end: edits.at(-1)!.end, edits });
  };
  visit(tree, (node, _index, parent) => {
    if (node.type === "link") add(node, node.url);
    else if (node.type === "image") add(node, node.url, node.alt ?? undefined);
    else if (node.type === "linkReference") add(node, definitions.get(node.identifier));
    else if (node.type === "imageReference") add(node, definitions.get(node.identifier), node.alt ?? undefined);
    else if (node.type === "text" && parent?.type !== "link" && parent?.type !== "linkReference") {
      const { start, end } = rangeOf(node);
      links.push(...addressesIn(source.slice(start, end), start));
    }
  });
  return links;
}

/** Applies the edits of every link after the first `cap`. */
function dropLinks(source: string, links: CitationLink[], cap: number): string {
  let out = "";
  let at = 0;
  const edits = links.slice(cap).flatMap((link) => link.edits);
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    if (start < at) continue;
    // `<[docs](url)>` must not become the tag `<docs>`, which the App hides.
    const space = source[start - 1] === "<" && /^\w/.test(text || source.slice(end)) ? " " : "";
    out += source.slice(at, start) + space + text;
    at = end;
  }
  return out + source.slice(at);
}

/** Keeps the first `cap` links. `dropped` holds the others as they were written. */
export function capCitationLinks(source: string, cap: number): { text: string; dropped: string[] } {
  let text = source;
  let dropped: string[] | undefined;
  const written = (links: CitationLink[]) => links.map(({ start, end }) => text.slice(start, end));
  try {
    // Dropping a link can form another one, as in `[https://a.co](https://a.co)`.
    for (let pass = 0; pass < 5 && !isHostile(text); pass += 1) {
      const links = findCitationLinks(text);
      if (links.length <= cap) return { text, dropped: dropped ?? [] };
      dropped ??= written(links.slice(cap));
      text = dropLinks(text, links, cap);
    }
  } catch (error) {
    // The parser ran out of stack.
    if (!(error instanceof RangeError)) throw error;
  }
  const addresses = addressesIn(text);
  return { text: dropLinks(text, addresses, 0), dropped: dropped ?? written(addresses) };
}
