/** Extra removal allowance of the rm guard: regenerable folders inside a worktree copy. */

import { isAbsolute, relative, resolve } from "path";

/** Folders a build or install brings back, so removing one inside a worktree loses nothing. */
const REGENERABLE_DIRS: ReadonlySet<string> = new Set(["node_modules", ".next", "dist", "target", "test-results", "playwright-report"]);

/** True when `abs` is a regenerable folder inside a copy (at least `<copy>/<dir>`) under the worktree root. */
export function regenerableInWorktree(abs: string, root: string | undefined): boolean {
  if (!root || !isAbsolute(root)) return false;
  const rel = relative(resolve(root), abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split("/");
  return parts.length >= 2 && REGENERABLE_DIRS.has(parts[parts.length - 1]!);
}
