import { copyFileSync, globSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const output = process.argv[2];
const pubchi = output === "dist-pubchi" || output === "dist-pubchi-migrate";
if (process.argv.length !== 3 || (!pubchi && output !== "dist" && output !== "dist-contract")) {
  throw new Error("Usage: node scripts/copy-build-assets.mjs <dist|dist-contract|dist-pubchi|dist-pubchi-migrate>");
}

for (const directory of pubchi ? ["pubchi-migrations"] : ["migrations", "pubchi-migrations"]) {
  const relative = join("infrastructure", "database", directory);
  const source = join("src", relative);
  const target = join(output, relative);
  const files = globSync("*.sql", { cwd: source });
  if (!files.length) throw new Error(`No SQL migrations found in ${source}`);
  mkdirSync(target, { recursive: true });
  for (const file of files) copyFileSync(join(source, file), join(target, file));
}

// Pubchi reads the Kit schema directly. The combined build also has a legacy Jeb path.
if (output === "dist" || output === "dist-pubchi") {
  for (const subdir of output === "dist" ? ["scout", "bot-kit/scout"] : ["bot-kit/scout"]) {
    const target = join(output, subdir);
    mkdirSync(target, { recursive: true });
    copyFileSync("src/bot-kit/scout/schema.golden.json", join(target, "schema.golden.json"));
  }
}
