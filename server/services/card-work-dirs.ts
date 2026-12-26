/**
 * The folders a card says its work lives in: the `dir:` lines of its
 * description. Such a repository may be no project and have no registered
 * worktree, so nothing else on the board leads to it.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const DIR_LINE = /^[ \t]*dir:[ \t]*(.+?)[ \t]*$/gm;

/** The checkout that holds `path`; the home and what is above it only when named itself. */
function checkoutOf(path: string, home: string): string | null {
  for (let dir = path; dir !== dirname(dir); dir = dirname(dir)) {
    if (dir === home && dir !== path) return null;
    if (existsSync(join(dir, ".git"))) return dir;
  }
  return null;
}

/** The git checkouts named by the `dir:` lines that exist on this machine. */
export function cardWorkDirs(description: string | null | undefined, home: string = homedir()): string[] {
  const roots = new Set<string>();
  for (const match of (description ?? "").matchAll(DIR_LINE)) {
    const written = match[1]!.replace(/^[`"']|[`"']$/g, "");
    // A path may hold spaces, and a remark may follow it: the whole text first.
    for (const text of [written, written.split(/[`"'\s]/)[0]!]) {
      const path = text === "~" || text.startsWith("~/") ? join(home, text.slice(1)) : text;
      if (!isAbsolute(path) || !existsSync(path)) continue;
      const root = checkoutOf(resolve(path), resolve(home));
      if (root) roots.add(root);
      break;
    }
  }
  return [...roots];
}
