import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { importSpecs } from "../helpers/import-specs.js";

type Manifest = {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
};

function packageName(spec: string): string {
  return spec
    .split("/")
    .slice(0, spec.startsWith("@") ? 2 : 1)
    .join("/");
}

function projectFiles(project: string): string[] {
  return execFileSync("tsc", ["-p", resolve(project), "--listFilesOnly"], { encoding: "utf8" })
    .trim()
    .split(/\r?\n/);
}

const root = JSON.parse(readFileSync("package.json", "utf8")) as Manifest & { workspaces: string[] };
const versions = new Map<string, { version: string; owner: string }>();
const problems = new Set<string>();

function checkVersion(name: string, version: string, owner: string): void {
  const pin = versions.get(name);
  if (!pin) versions.set(name, { version, owner });
  else if (pin.version !== version) {
    problems.add(`${name}: ${owner} specifies ${version}, but ${pin.owner} specifies ${pin.version}`);
  }
}

const directories = [".", ...root.workspaces];
const sourceRoots = directories.map((dir) => resolve(dir, "src") + sep);
const scriptProjects = ["tsconfig.ops.json", "tsconfig.drill.json"];
const jebSource = resolve("apps/jeb/src") + sep;
const operatorImports = new Set<string>();

for (const dir of directories) {
  const owner = join(dir, "package.json");
  const manifest: Manifest = dir === "." ? root : JSON.parse(readFileSync(owner, "utf8"));
  checkVersion(manifest.name, manifest.version, owner);
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) checkVersion(name, version, owner);

  // Check standalone entry points as well as runtimes, counting shared modules only once.
  const projects = [join(dir, dir === "." || manifest.name === "@pubky/jeb" ? "tsconfig.build.json" : "tsconfig.json")];
  if (dir === ".") projects.push(...scriptProjects);
  if (manifest.name === "@pubky/pubchi") projects.push(join(dir, "tsconfig.migrate.json"));
  const files = new Set<string>();
  for (const project of projects) {
    const scripts = scriptProjects.includes(project);
    const source = resolve(dir, scripts ? "scripts" : "src") + sep;
    const inputs = projectFiles(project).map((file) => realpathSync(file));
    const sources = inputs.filter((file) => file.startsWith(source) && !file.endsWith(".json"));
    if (!sources.length) throw new Error(`No source files found for ${project}`);
    for (const file of sources) files.add(file);
    for (const file of inputs) {
      // Operator scripts use Jeb internals. Check those against Jeb's manifest below.
      if (scripts && file.startsWith(jebSource)) {
        if (!file.endsWith(".json")) operatorImports.add(file);
        continue;
      }
      if (!file.startsWith(source) && sourceRoots.some((root) => file.startsWith(root))) {
        problems.add(`${project} includes another workspace's source: ${relative(process.cwd(), file)}`);
      }
    }
  }
  if (manifest.name === "@pubky/jeb") {
    for (const file of operatorImports) files.add(file);
  }
  for (const file of files) {
    const path = relative(process.cwd(), file);
    for (const spec of importSpecs(path, readFileSync(file, "utf8"))) {
      if (spec.startsWith(".") || isBuiltin(spec)) continue;
      const name = packageName(spec);
      if (name !== manifest.name && !Object.hasOwn(manifest.dependencies ?? {}, name)) {
        problems.add(`${path} imports ${spec} without declaring ${name} in ${owner} dependencies`);
      }
    }
  }
  console.log(`Checked ${files.size} production sources against ${owner}`);
}

// TypeScript can also successfully compile a consumer against workspace source.
// Require the shipped declarations even if the source happens to type-check.
const consumer = new Set(projectFiles("tests/workspaces").map((file) => realpathSync(file)));
for (const [pkg, entries] of Object.entries({
  "pubchi-schemas": ["index"],
  "bot-kit": ["index", "brain/index", "log", "nlq/index"],
})) {
  for (const entry of entries) {
    const declaration = resolve("packages", pkg, "dist", entry + ".d.ts");
    if (!consumer.has(declaration)) problems.add(`Standalone consumer did not load ${declaration}`);
  }
  const src = resolve("packages", pkg, "src") + sep;
  for (const file of consumer) {
    if (file.startsWith(src)) problems.add(`Standalone consumer leaked workspace source ${file}`);
  }
}
if (problems.size) throw new Error([...problems].join("\n"));
