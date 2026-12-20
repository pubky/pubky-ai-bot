import { createSearchWebTool as create } from "@pubky/bot-kit/web/tools";
import { envSwitchOn } from "../switches.js";
export * from "@pubky/bot-kit/web/tools";

export function createSearchWebTool(opts: Parameters<typeof create>[0]) {
  return create({ envSwitchOn, ...opts });
}
