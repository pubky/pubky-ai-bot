import { execFileSync } from "node:child_process";
import fs from "node:fs";

export function findPgBinary(name: "pg_dump" | "pg_restore", major: number): string {
  const candidates = [`/opt/homebrew/opt/postgresql@${major}/bin/${name}`, `/usr/lib/postgresql/${major}/bin/${name}`];
  const bin = candidates.find((candidate) => fs.existsSync(candidate)) ?? name;
  let version: string;
  try {
    version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
  } catch (cause) {
    throw new Error(`Cannot run ${bin} --version. Install the PostgreSQL ${major} client tools.`, { cause });
  }
  const reportedMajor = version.match(/\(PostgreSQL\)\s+(\d+)(?:\.|\s|$)/)?.[1];
  if (Number(reportedMajor) !== major) {
    throw new Error(`Expected ${name} for PostgreSQL ${major}, got ${version} from ${bin}.`);
  }
  return bin;
}
