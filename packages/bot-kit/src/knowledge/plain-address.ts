/**
 * A query, fragment, parameter or user name, also escaped, an escaped `%`, which can hide any of them, and a dot
 * segment, which makes a URL drop the part before it.
 */
const MORE_THAN_A_PATH = /[?#;=@]|%(?:25|3b|3d|40)|\/(?:\.|%2e){1,2}(?:\/|$)/i;

/**
 * True for an address that is only a path on a host. Anything more can carry a
 * token, so no other address is read, stored, cited or logged. A string is also
 * checked as it is written, because parsing drops `/a;token=x/..`.
 */
export function isPlainAddress(address: URL | string): boolean {
  return URL.canParse(address) && ![String(address), new URL(address).href].some((text) => MORE_THAN_A_PATH.test(text));
}
