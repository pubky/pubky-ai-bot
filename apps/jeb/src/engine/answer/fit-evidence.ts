/** The first `max` characters, without half of a character pair at the end. */
export function cutText(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** A shorter piece of a passage says too little to cite. */
const MIN_PASSAGE = 200;
const ADDRESS = /^(?:https?|pubky):\/\/\S*$/i;
/** The start of an address at the end of a cut text. */
const PART_OF_ADDRESS = /\b(?:https?|pubky)(?::[^\s"\\]*)?$/i;

function toJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    // A cycle, a BigInt or nesting too deep to read.
    return "[unreadable result]";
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
  let keep = field.text.length;
  for (let json = toJson(copy); json.length > max; json = toJson(copy)) {
    keep -= Math.max(1, Math.ceil((json.length - max) / 6));
    if (keep < MIN_PASSAGE) return undefined;
    field.holder[field.key] = `${cutText(field.text, keep).replace(PART_OF_ADDRESS, "")}…`;
  }
  return toJson(copy);
}

/**
 * JSON of a tool result in at most `max` characters. A list keeps whole items
 * in their order. The first one that does not fit keeps all its fields and
 * loses the end of its text, so a passage never loses its source URL.
 */
export function fitEvidence(value: unknown, max: number): string {
  const whole = toJson(value);
  if (whole.length <= max) return whole;
  let fitted: string | undefined;
  try {
    fitted = fitList(value, max) ?? shortened(value, max);
  } catch {
    // Not plain JSON, such as a cycle. Cut as text below.
  }
  // Nothing to keep whole. Plain text is cut, but not in the middle of an address.
  return fitted ?? cutText(whole, max).replace(PART_OF_ADDRESS, "");
}

/** Fills the longest list of a result with whole items, or nothing when not even part of one fits. */
function fitList(value: unknown, max: number): string | undefined {
  const holder = (Array.isArray(value) ? { items: value } : value) as Record<string, unknown>;
  const lists = Object.entries(typeof value === "object" && value !== null ? holder : {}).flatMap(([key, list]) =>
    Array.isArray(list) && list.length > 0 ? [{ key, list: list as unknown[], size: toJson(list).length }] : [],
  );
  const main = lists.sort((a, b) => b.size - a.size)[0];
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
    const separator = items.length > 0 ? 1 : 0;
    if (json.length + separator > room) {
      const part = shortened(item, room - separator);
      if (part) items.push(part);
      break;
    }
    items.push(json);
    room -= json.length + separator;
  }
  return items.length > 0 ? withItems(items) : undefined;
}
