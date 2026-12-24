import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** The links and the text of a post as Pubky App shows them. The App renders posts with remark-gfm. */
export function renderPost(markdown: string): { links: string[]; text: string } {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const addresses = new Map<string, string>();
  const links: string[] = [];
  let text = "";
  const each = (node: Nodes, visit: (node: Nodes) => void) => {
    visit(node);
    if ("children" in node) for (const child of node.children) each(child, visit);
  };
  each(tree, (node) => {
    if (node.type === "definition" && !addresses.has(node.identifier)) addresses.set(node.identifier, node.url);
  });
  each(tree, (node) => {
    const url =
      node.type === "link" ? node.url : node.type === "linkReference" ? addresses.get(node.identifier) : undefined;
    if (url && /^(?:https?|pubky):/i.test(url)) links.push(url);
    if ("value" in node && node.type !== "html") text += ` ${node.value}`;
    if ("alt" in node) text += ` ${node.alt}`;
  });
  return { links, text };
}
