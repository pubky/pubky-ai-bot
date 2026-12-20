import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { build } from "esbuild";
import kit from "../packages/bot-kit/package.json" with { type: "json" };

const role = process.argv[2];
if (role !== "pubchi" && role !== "knowledge") throw new Error("Expected pubchi or knowledge");
const app = JSON.parse(readFileSync(`apps/${role}/package.json`, "utf8"));
const entry = role === "pubchi" ? "pubchi-main.js" : "main.js";

// Trace compiled imports across the workspace link. Copy the original modules
// so Node still resolves package exports and Scout's import.meta.url at runtime.
const dependencies = { ...app.dependencies, ...kit.dependencies };
const { metafile } = await build({
  entryPoints: [`apps/${role}/dist/${entry}`],
  external: Object.keys(dependencies).filter((name) => name !== kit.name),
  bundle: true,
  format: "esm",
  platform: "node",
  metafile: true,
  write: false,
});

const dist = "packages/bot-kit/dist/";
const files = Object.keys(metafile.inputs).filter((path) => path.startsWith(dist));
if (!files.length) throw new Error(`${role} did not resolve the compiled Bot Kit workspace`);
// The golden schema is read from disk, outside the JavaScript import graph.
if (role === "pubchi") files.push(dist + "scout/schema.golden.json");
const output = `dist-${role}-kit`;
rmSync(output, { recursive: true, force: true });
for (const source of files) {
  const target = join(output, relative(dist, source));
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}
