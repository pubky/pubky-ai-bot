/** The first `max` characters, without half of a character pair at the end. */
export function cutText(text: string, max: number): string {
  return text.slice(0, limitOf(max)).replace(/[\uD800-\uDBFF]$/, "");
}

/** A limit that is not a number, or below zero, leaves no room. */
const limitOf = (max: number) => (Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0);

/** A shorter piece of a passage says too little to cite. */
const MIN_PASSAGE = 200;
/** Stands for a result with no room for one whole item. */
const OMITTED = '{"omitted":"no room"}';
const ADDRESS = /^(?:https?|pubky):\/\/\S*$/i;
/** The start of an address at the end of a cut text. */
const PART_OF_ADDRESS = /\b(?:https?|pubky)(?::[^\s"\\]*)?$/i;

function toJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    // A cycle, a BigInt or nesting too deep to read.
    return '{"omitted":"unreadable"}';
  }
}

interface TextField {
  holder: Record<string, unknown>;
  key: string;
  text: string;
}

/** The longest text inside a value. An address is never cut, because a part of it leads nowhere. */
function longestText(value: unknown, best?: TextField): TextField | undefined {
  let found = best;
  if (typeof value !== "object" || value === null) return found;
  const holder = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(holder)) {
    if (typeof child !== "string") found = longestText(child, found);
    else if (child.length > (found?.text.length ?? 0) && !ADDRESS.test(child)) found = { holder, key, text: child };
  }
  return found;
}

/** The value with its longest text cut so that its JSON fits, or nothing when too little of that text would stay. */
function shortened(value: unknown, max: number): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const copy = JSON.parse(toJson(value)) as unknown;
  const field = longestText(copy);
  if (!field) return undefined;
  const withText = (text: string) => {
    field.holder[field.key] = text;
    return toJson(copy);
  };
  // Escapes make the JSON longer than the text, so this can need a few steps.
  for (let keep = max - withText("").length - 1; keep >= MIN_PASSAGE; keep = Math.floor(keep * 0.9)) {
    const json = withText(`${cutText(field.text, keep).replace(PART_OF_ADDRESS, "")}…`);
    if (json.length <= max) return json;
  }
  return undefined;
}

/** Fills the longest list of a result with its items in order, or nothing when not even part of one fits. */
function fitList(value: object, max: number): string | undefined {
  const holder = (Array.isArray(value) ? { items: value } : value) as Record<string, unknown>;
  const [main] = Object.entries(holder)
    .flatMap(([key, list]) =>
      Array.isArray(list) ? [{ key, list: list as unknown[], size: toJson(list).length }] : [],
    )
    .sort((a, b) => b.size - a.size);
  if (!main) return undefined;
  const withItems = (items: string[]) =>
    `{${Object.entries(holder)
      .filter(([, field]) => field !== undefined)
      .map(([key, field]) => `${JSON.stringify(key)}:${key === main.key ? `[${items.join(",")}]` : toJson(field)}`)
      .join(",")}}`;
  const items: string[] = [];
  let room = max - withItems([]).length;
  for (const item of main.list) {
    const json = toJson(item);
    // The comma before every item but the first.
    const space = room - (items.length > 0 ? 1 : 0);
    const fitted = json.length <= space ? json : shortened(item, space);
    if (!fitted) continue;
    items.push(fitted);
    room = space - fitted.length;
  }
  return items.length > 0 ? withItems(items) : undefined;
}

/**
 * A tool result in at most `max` characters. A list keeps whole items, and an
 * item without enough room keeps all its fields and loses the end of its text,
 * or is left out. So no passage is ever without its source. Only plain text is
 * cut anywhere.
 */
export function fitEvidence(value: unknown, max: number): string {
  const limit = limitOf(max);
  const whole = toJson(value);
  if (whole.length <= limit) return whole;
  if (typeof value !== "object" || value === null) return cutText(whole, limit).replace(PART_OF_ADDRESS, "");
  let fitted: string | undefined;
  try {
    fitted = fitList(value, limit) ?? shortened(value, limit);
  } catch {
    // Not plain JSON, such as a cycle.
  }
  return fitted ?? (OMITTED.length <= limit ? OMITTED : "");
}
