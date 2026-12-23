/** Parameter names that always carry a secret, compared in lower case without punctuation. */
const SECRET_PARAM = new RegExp(
  [
    // Tokens, except the ones that only mark a position in a list.
    "(?<!page|pages|pagination|next|prev|previous|continuation|cursor|skip|sync)token$",
    "(?:secret|password|passwd|passphrase|passcode|pwd|credentials?|signature|jwt|bearer)$",
    "(?:api|access|secret|auth|app|consumer|subscription|private|account|shared|client|license|rl|signing|encryption|master)key(?:id)?$",
    "sess(?:ion)?id$",
    "^(?:auth|authorization|pass|sig)$",
  ].join("|"),
);

/** Names that are ordinary words too. They count only with a value that looks generated. */
const AMBIGUOUS_PARAM = /^(?:key|code|session|sid|ticket)$/;
const GENERATED_VALUE = /^(?=.*\d)[\w.~+/=-]{16,}$/;

/** Whether a URL carries a user name, a password or a parameter that holds a secret. */
export function carriesCredentials(url: URL): boolean {
  if (url.username || url.password) return true;
  // Path parameters (`;jsessionid=`) and the fragment are stored and logged with the rest. An undecoded `&amp;` also
  // splits at `;`. A plain anchor such as `#authorization` has no value and is not a parameter.
  const pathParams = url.pathname.replace(/^[^;]*/, "");
  const params = new URLSearchParams(`${pathParams}&${url.search}&${url.hash}`.replace(/[?#;]/g, "&"));
  return [...params].some(([name, value]) => {
    const plain = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (value === "") return false;
    return SECRET_PARAM.test(plain) || (AMBIGUOUS_PARAM.test(plain) && GENERATED_VALUE.test(value));
  });
}
