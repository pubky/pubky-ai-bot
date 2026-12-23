/** File types that never hold indexable text. */
export const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".pdf",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".wasm",
  ".zip",
  ".gz",
  ".mp4",
  ".bin",
]);

export function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replaceAll("\\", "/");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i];
    if (c === "*") {
      if (norm[i + 1] === "*") {
        const slash = norm[i + 2] === "/" ? 1 : 0;
        re += slash ? "(?:.*/)?" : ".*";
        i += 1 + slash;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$+{}[]()|.".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

export function matchAny(relPath: string, patterns: string[], opts?: { basename?: boolean }): boolean {
  const norm = relPath.replaceAll("\\", "/");
  const base = norm.split("/").pop() ?? "";
  return patterns.some((p) => {
    const re = globToRegExp(p);
    if (re.test(norm)) return true;
    if (opts?.basename && re.test(base)) return true;
    return false;
  });
}

export function selectedByGlobs(relPath: string, include: string[], exclude: string[]): boolean {
  if (include.length === 0) return false;
  if (!matchAny(relPath, include)) return false;
  if (exclude.length > 0 && matchAny(relPath, exclude, { basename: true })) return false;
  return true;
}

/**
 * Whether the globs could select a file somewhere below `relDir`. Reads only
 * the literal start of each include pattern, so it can say yes too often.
 */
export function maySelectBelow(relDir: string, include: string[], exclude: string[]): boolean {
  if (relDir === "") return true;
  const dir = `${relDir.replaceAll("\\", "/").toLowerCase()}/`;
  // A pattern that ends in `**` covers everything below a directory it matches.
  if (exclude.some((p) => p.endsWith("**") && globToRegExp(p).test(dir))) return false;
  return include.some((p) => {
    const start = (p.replaceAll("\\", "/").split(/[*?]/)[0] ?? "").toLowerCase();
    return start.startsWith(dir) || dir.startsWith(start);
  });
}
