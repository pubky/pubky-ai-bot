import { copyFileSync, globSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const output = process.argv[2];
if (process.argv.length !== 3 || (output !== "dist" && output !== "dist-contract")) {
  throw new Error("Usage: node scripts/copy-build-assets.mjs <dist|dist-contract>");
}

for (const directory of ["migrations", "pubchi-migrations"]) {
  const relative = join("infrastructure", "database", directory);
  const source = join("src", relative);
  const target = join(output, relative);
  const files = globSync("*.sql", { cwd: source });
  if (!files.length) throw new Error(`No SQL migrations found in ${source}`);
  mkdirSync(target, { recursive: true });
  for (const file of files) copyFileSync(join(source, file), join(target, file));
}

// The runtime loads this schema from both the legacy Jeb and Bot Kit paths.
if (output === "dist") {
  for (const target of ["dist/scout", "dist/bot-kit/scout"]) {
    mkdirSync(target, { recursive: true });
    copyFileSync("packages/bot-kit/src/scout/schema.golden.json", join(target, "schema.golden.json"));
  }
}
