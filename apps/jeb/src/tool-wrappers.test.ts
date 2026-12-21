import { beforeEach, describe, expect, it, vi } from "vitest";

const kit = vi.hoisted(() => ({
  scout: vi.fn<(opts: unknown) => unknown>(),
  web: vi.fn<(opts: unknown) => unknown>(),
}));
vi.mock("@pubky/bot-kit/scout/tools", () => ({ createScoutTools: kit.scout }));
vi.mock("@pubky/bot-kit/web/tools", () => ({ createSearchWebTool: kit.web }));

import { createScoutTools } from "./scout/tools.js";
import { envSwitchOn } from "./switches.js";
import { createSearchWebTool } from "./web/tools.js";

describe("Jeb tool wrappers", () => {
  beforeEach(() => {
    kit.scout.mockReset();
    kit.web.mockReset();
  });

  it.each([
    ["Scout", createScoutTools, kit.scout],
    ["web search", createSearchWebTool, kit.web],
  ] as const)("keeps the environment switch for %s when the option is undefined", (_, create, created) => {
    create({ envSwitchOn: undefined } as never);
    expect(created.mock.calls[0]?.[0]).toMatchObject({ envSwitchOn });
  });

  it.each([
    ["Scout", createScoutTools, kit.scout],
    ["web search", createSearchWebTool, kit.web],
  ] as const)("passes a caller's switch through for %s", (_, create, created) => {
    const own = () => true;
    create({ envSwitchOn: own } as never);
    expect(created.mock.calls[0]?.[0]).toMatchObject({ envSwitchOn: own });
  });
});
