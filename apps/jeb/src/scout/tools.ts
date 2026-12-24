import { createScoutTools as create } from "@pubky/bot-kit/scout/tools";
import { envSwitchOn } from "../switches.js";
export * from "@pubky/bot-kit/scout/tools";

export function createScoutTools(opts: Parameters<typeof create>[0]) {
  // A spread would let an explicit `undefined` replace the environment switch.
  return create({ ...opts, envSwitchOn: opts.envSwitchOn ?? envSwitchOn });
}
