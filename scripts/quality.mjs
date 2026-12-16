import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";

const [mode, base, ...extra] = process.argv.slice(2);
const lint = ["oxlint", "--type-aware", "--deny-warnings"];
const commands = {
  lint: lint,
  "lint:fix": [...lint, "--fix"],
  "format:check": ["oxfmt", "--check"],
  format: ["oxfmt", "--write"],
};

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

// CI checks the entire push or PR merge. Never fall back to an empty working tree diff.
const ci = mode === "quality:changed";
if (ci && (!base || extra.length)) {
  console.error("Usage: npm run quality:changed -- <base-commit>");
  process.exit(2);
}
if (!ci && (!Object.hasOwn(commands, mode) || base !== undefined)) {
  console.error("Usage: npm run lint|lint:fix|format|format:check");
  process.exit(2);
}

// Ignore changes made only on the target branch since this branch forked.
const range = ci
  ? ["--merge-base", git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim(), "HEAD"]
  : ["HEAD"];
const changed = git("diff", "--name-only", "-z", "--diff-filter=ACMRT", ...range, "--");
const untracked = ci ? "" : git("ls-files", "--others", "--exclude-standard", "-z");
const files = (changed + untracked)
  .split("\0")
  .filter((file) => /\.[cm]?[jt]s$/u.test(file) && lstatSync(file).isFile())
  .map((file) => `./${file}`);

console.log(`Checking ${files.length} changed TypeScript/JavaScript files.`);
if (!files.length) process.exit(0);

for (const task of ci ? ["lint", "format:check"] : [mode]) {
  const [command, ...args] = commands[task];
  const result = spawnSync(command, [...args, "--", ...files], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = 1;
}
