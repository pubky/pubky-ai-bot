import { createScoutTools as create } from "@pubky/bot-kit/scout/tools";
import { envSwitchOn } from "../switches.js";
export * from "@pubky/bot-kit/scout/tools";

export function createScoutTools(opts: Parameters<typeof create>[0]) {
  return create({ envSwitchOn, ...opts });
}
