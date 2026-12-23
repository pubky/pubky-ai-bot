/** Parameter names that always carry a secret, compared in lower case without punctuation. */
const SECRET_PARAM = new RegExp(
  [
    // Tokens, except the ones that only mark a position in a list.
    "(?<!page|pages|pagination|next|prev|previous|continuation|cursor|skip|sync)token(?:hint)?$",
    "(?:secret|password|passwd|passphrase|passcode|pwd|credentials?|signature|jwt|bearer|assertion|samlresponse)$",
    "(?:api|access|secret|auth|app|consumer|subscription|private|account|shared|client|license|rl|signing|encryption|master)key(?:id)?$",
    "sess(?:ion)?id$",
    "^(?:auth|authorization|pass|sig)$",
  ].join("|"),
);

/** Names that are ordinary words too. Whether they hold a secret depends on the value. */
const AMBIGUOUS_PARAM = /^(?:key|code|session|sid|ticket)$/;
const LONG_RUN = /[\w.~+/=-]{16,}/g;
const SEPARATOR = /[?&#;/]/;

/** Decodes ASCII only, so one invalid or foreign escape does not hide the rest. */
function decodeAscii(text: string): string {
  return text.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** The name as a whole and, for `user[sig]`, its last key. List marks such as `[0]` say nothing. */
function plainNames(raw: string): string[] {
  const name = decodeAscii(raw).replace(/(?:\[\d*\])+$/, "");
  return [name, name.slice(name.lastIndexOf("[") + 1)].map((part) => part.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

/** Words with a date or a number, such as `conference-2026-03-10`. */
function isSlug(run: string): boolean {
  const parts = run.split(/[-_.~+/=]/);
  return (
    parts.every((part) => /^(?:[a-z]{0,20}|\d{1,8})$/i.test(part)) &&
    parts.some((part) => /^[a-z]{3,}$/i.test(part)) &&
    run.replace(/\D/g, "").length <= 8
  );
}

const looksGenerated = (value: string) => (value.match(LONG_RUN) ?? []).some((run) => /\d/.test(run) && !isSlug(run));

/**
 * Reads every `name=value` of a text. A separator at the start of a value
 * belongs to it, because `?password=;x` holds a password. An empty value ends
 * at `&` or at the end. `nested` marks a pair inside another value.
 */
function* pairs(text: string): Generator<{ name: string; value: string; nested: boolean }> {
  let from = 0;
  for (let at = text.indexOf("="); at >= 0; at = text.indexOf("=", at + 1)) {
    let start = at;
    while (start > from && !SEPARATOR.test(text[start - 1]!)) start -= 1;
    const value = text.slice(at + 1, at + 201).split("&", 1)[0] ?? "";
    if (value !== "") yield { name: text.slice(start, at), value, nested: start === from && from > 0 };
    from = at + 1;
  }
}

/**
 * Whether a URL carries a user name, a password or a parameter that holds a
 * secret. `unclear` means that only the look of a value says so, or that the
 * secret is inside the value of another parameter.
 */
export function urlSecrecy(url: URL): "secret" | "unclear" | "none" {
  if (url.username || url.password) return "secret";
  let unclear = false;
  let path = url.pathname;
  let rest = url.search + url.hash;
  // Encoded text is read again after decoding, twice for a URL inside a URL.
  for (let depth = 0; depth < 3; depth += 1) {
    // Path parameters (`;jsessionid=`) and the fragment are stored and logged with the query. They are read as one
    // text, because an unencoded `?` or `#` can start a value too.
    for (const { name: raw, value, nested } of pairs(path.replace(/^[^;]*/, "") + rest)) {
      const names = plainNames(raw);
      if (names.some((name) => SECRET_PARAM.test(name))) {
        if (depth === 0 && !nested) return "secret";
        unclear = true;
      } else if (names.some((name) => AMBIGUOUS_PARAM.test(name)) && looksGenerated(decodeAscii(value))) unclear = true;
    }
    const decoded = [decodeAscii(path), decodeAscii(rest)] as const;
    if (decoded[0] === path && decoded[1] === rest) break;
    [path, rest] = decoded;
  }
  return unclear ? "unclear" : "none";
}

export function carriesCredentials(url: URL): boolean {
  return urlSecrecy(url) !== "none";
}
