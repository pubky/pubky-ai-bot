/** An escaped character, also when the escape itself was escaped again. */
const escaped = (hex: string) => `%(?:25)*(?:${hex})`;
const AND = `(?:&|${escaped("23|26")})`;
const SLASH = `(?:/|${escaped("2f")})`;
/** The `://` of a URL, also with one slash or with more. */
const SCHEME_END = `(?::|${escaped("3a")})${SLASH}+(?!${SLASH})`;

/**
 * Where something other than the path starts inside it: a parameter or query,
 * also an escaped one, or a URL with a user name. An escaped `#` or `&` can
 * belong to a name (`/docs/C%23/`), so it needs a value after it.
 */
const END_OF_PATH = new RegExp(
  [
    ";",
    escaped("3b|3f"),
    `${AND}(?:(?!${AND})[^/])*(?:=|${escaped("3d")})`,
    `${SCHEME_END}(?:(?!${SCHEME_END})[^/])*(?:@|${escaped("40")})`,
  ].join("|"),
  "i",
);

/**
 * The address of a page without a user name, query, fragment or path
 * parameter. Each of them can carry a token, and no list of names finds every
 * one, so only this address is stored, cited and logged.
 */
export function pageUrl(url: URL): URL {
  const page = new URL("/", url);
  page.username = "";
  page.password = "";
  const end = url.pathname.search(END_OF_PATH);
  page.pathname = end < 0 ? url.pathname : url.pathname.slice(0, end);
  return page;
}
