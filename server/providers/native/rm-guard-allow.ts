/** Extra removal allowances of the rm guard: regenerable folders in worktrees and the configured prefixes. */

import { isAbsolute, relative, resolve } from "path";
import type { TurnScope } from "./permissions";

/** Folders a build or install brings back, so removing one inside a worktree loses nothing. */
const REBUILDABLE_DIRS: ReadonlySet<string> = new Set(["node_modules", ".next", "dist", "target", "test-results", "playwright-report"]);

/** True when `abs` is a regenerable folder inside a copy (at least `<copy>/<dir>`) under the worktree root. */
export function rebuildableInWorktree(abs: string, root: string | undefined): boolean {
  if (!root || !isAbsolute(root)) return false;
  const rel = relative(resolve(root), abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split("/");
  return parts.length >= 2 && REBUILDABLE_DIRS.has(parts[parts.length - 1]!);
}

/** True when `abs` sits strictly under one of the configured prefixes (never the prefix itself, never `/`). */
export function underAllowedFolder(abs: string, prefixes: readonly string[] | undefined): boolean {
  for (const raw of prefixes ?? []) {
    if (!isAbsolute(raw)) continue;
    const prefix = resolve(raw);
    if (prefix === "/") continue;
    const rel = relative(prefix, abs);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return true;
  }
  return false;
}

/**
 * `ssh [flags] host rm [-rRfvd] /abs/path...` where every path sits strictly under a configured
 * deletable prefix. The remote cwd is unknown, so only absolute literal paths count.
 */
export function proveSshRm(values: string[], scope?: TurnScope): boolean {
  let i = 0;
  while (i < values.length && /^-[46AaCqTtvx]+$/.test(values[i]!)) i++;
  const host = values[i++];
  if (!host || host.startsWith("-") || values[i++] !== "rm") return false;
  let optionsOver = false;
  let targets = 0;
  for (; i < values.length; i++) {
    const v = values[i]!;
    if (!optionsOver && v === "--") { optionsOver = true; continue; }
    if (!optionsOver && v.startsWith("-")) {
      if (!/^-[rRfvd]+$/.test(v)) return false;
      continue;
    }
    if (!isAbsolute(v) || v.split("/").includes("..") || /[\s*?[\]{}$`~]/.test(v)) return false;
    if (!underAllowedFolder(resolve(v), scope?.deletableFolders)) return false;
    targets++;
  }
  return targets > 0;
}
