import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { build } from "esbuild";
import app from "../apps/pubchi/package.json" with { type: "json" };
import kit from "../packages/bot-kit/package.json" with { type: "json" };

// Trace compiled imports across the workspace link. Copy the original modules
// so Node still resolves package exports and Scout's import.meta.url at runtime.
const dependencies = { ...app.dependencies, ...kit.dependencies };
const { metafile } = await build({
  entryPoints: ["apps/pubchi/dist/pubchi-main.js"],
  external: Object.keys(dependencies).filter((name) => name !== kit.name),
  bundle: true,
  format: "esm",
  platform: "node",
  metafile: true,
  write: false,
});

const dist = "packages/bot-kit/dist/";
const files = Object.keys(metafile.inputs).filter((path) => path.startsWith(dist));
if (!files.length) throw new Error("Pubchi did not resolve the compiled Bot Kit workspace");
// The golden schema is read from disk, outside the JavaScript import graph.
files.push(dist + "scout/schema.golden.json");
for (const source of files) {
  const target = join("dist-pubchi-kit", relative(dist, source));
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}
