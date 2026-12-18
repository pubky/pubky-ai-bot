// tsc -b does not remove outputs for deleted sources. Invalidate the matching
// build info too, otherwise TypeScript can skip emitting an entire project.
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const outputs = {
  root: ["dist", "tsconfig.build.tsbuildinfo", "tsconfig.drill.tsbuildinfo"],
  contract: ["dist-contract", "tsconfig.contract.tsbuildinfo"],
  jeb: ["apps/jeb/dist", "apps/jeb/tsconfig.build.tsbuildinfo"],
  knowledge: ["apps/knowledge/dist", "apps/knowledge/tsconfig.tsbuildinfo"],
  pubchi: ["apps/pubchi/dist", "apps/pubchi/tsconfig.tsbuildinfo"],
  "pubchi-migrate": ["apps/pubchi/dist-migrate", "apps/pubchi/tsconfig.migrate.tsbuildinfo"],
};
outputs.workspaces = [
  ...outputs.jeb,
  ...outputs.knowledge,
  ...outputs.pubchi,
  ...outputs["pubchi-migrate"],
  "packages/bot-kit/dist",
  "packages/bot-kit/tsconfig.tsbuildinfo",
  "packages/pubchi-schemas/dist",
  "packages/pubchi-schemas/tsconfig.tsbuildinfo",
];
const targets = process.argv.slice(2);
if (!targets.length || !targets.every((target) => Object.hasOwn(outputs, target))) {
  throw new Error("Expected a known build target");
}
for (const path of targets.flatMap((target) => outputs[target])) {
  rmSync(fileURLToPath(new URL("../" + path, import.meta.url)), { recursive: true, force: true });
}
