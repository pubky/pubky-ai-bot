import { copyFileSync, globSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = process.argv[2];
const pubchi = output === "apps/pubchi/dist" || output === "apps/pubchi/dist-migrate";
if (process.argv.length !== 3 || (!pubchi && output !== "apps/jeb/dist" && output !== "dist-contract")) {
  throw new Error("Expected a Jeb or Pubchi build output directory");
}
const relative = join("infrastructure", "database", pubchi ? "pubchi-migrations" : "migrations");
const source = resolve(root, pubchi ? "apps/pubchi" : "apps/jeb", "src", relative);
const target = resolve(root, output, relative);
const files = globSync("*.sql", { cwd: source });
if (!files.length) throw new Error(`No SQL migrations found in ${source}`);
mkdirSync(target, { recursive: true });
for (const file of files) copyFileSync(join(source, file), join(target, file));
