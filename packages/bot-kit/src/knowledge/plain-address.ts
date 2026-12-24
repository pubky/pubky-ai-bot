/** A query, fragment, parameter or user name, also escaped, and an escaped `%`, which can hide any of them. */
const MORE_THAN_A_PATH = /[?#;=@]|%(?:25|3b|3d|40)/i;

/**
 * True for an address that is only a path on a host. Anything more can carry a
 * token, so no other address is read, stored, cited or logged.
 */
export function isPlainAddress(address: URL | string): boolean {
  return URL.canParse(address) && !MORE_THAN_A_PATH.test(new URL(address).href);
}
