/** Extra removal allowances of the rm guard: regenerable folders in a worktree, and the folders the person listed. */

import { isAbsolute, posix, relative, resolve } from "path";
import type { TurnScope } from "./permissions";

/** Folders a build or install brings back, so removing one inside a worktree loses nothing. */
const BUILD_OUTPUT_DIRS: ReadonlySet<string> = new Set(["node_modules", ".next", "dist", "target", "test-results", "playwright-report"]);

/** True when `abs` is a regenerable folder inside a copy (at least `<copy>/<dir>`) under the worktree root. */
export function buildOutputInWorktree(abs: string, root: string | undefined): boolean {
  if (!root || !isAbsolute(root)) return false;
  const rel = relative(resolve(root), abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split("/");
  return parts.length >= 2 && BUILD_OUTPUT_DIRS.has(parts[parts.length - 1]!);
}

/** True when `abs` sits strictly under one of the listed folders (never the folder itself, never `/`). */
export function underErasableFolder(abs: string, folders: readonly string[] | undefined): boolean {
  for (const raw of folders ?? []) {
    if (!isAbsolute(raw)) continue;
    const folder = resolve(raw);
    if (folder === resolve("/")) continue;
    const rel = relative(folder, abs);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return true;
  }
  return false;
}

/** Remote paths are POSIX whatever this machine is: strictly under a listed folder. */
function underRemoteFolder(abs: string, folders: readonly string[] | undefined): boolean {
  for (const raw of folders ?? []) {
    if (!raw.startsWith("/")) continue;
    const folder = posix.resolve(raw);
    if (folder === "/") continue;
    const rel = posix.relative(folder, abs);
    if (rel && !rel.startsWith("..") && !posix.isAbsolute(rel)) return true;
  }
  return false;
}

/** What the remote shell reads as syntax or expands: any of these in an argument and the command is not proven. */
const REMOTE_SHELL_SYNTAX = /[\s\p{Cc};<>|&`$"'\\*?[\]{}()!#~]/u;

/**
 * `ssh [flags] host rm [-rRfvd] /abs/path...` where every path sits strictly under a listed
 * folder. The remote shell parses the joined arguments again, so an argument carrying shell
 * syntax (`a;reboot`, `a>x`, `a|sh`) is refused, and the remote cwd is unknown, so only
 * absolute literal paths count.
 */
export function proveSshRm(values: string[], scope?: TurnScope): boolean {
  let i = 0;
  while (i < values.length && /^-[46AaCqTtvx]+$/.test(values[i]!)) i++;
  const host = values[i++];
  if (!host || host.startsWith("-") || REMOTE_SHELL_SYNTAX.test(host) || values[i++] !== "rm") return false;
  let optionsOver = false;
  let targets = 0;
  for (; i < values.length; i++) {
    const v = values[i]!;
    if (!optionsOver && v === "--") { optionsOver = true; continue; }
    if (!optionsOver && v.startsWith("-")) {
      if (!/^-[rRfvd]+$/.test(v)) return false;
      continue;
    }
    if (!v.startsWith("/") || v.split("/").includes("..") || REMOTE_SHELL_SYNTAX.test(v)) return false;
    if (!underRemoteFolder(posix.resolve(v), scope?.deletableFolders)) return false;
    targets++;
  }
  return targets > 0;
}

/**
 * A recursive or forced rm in any spelling GNU rm accepts: a short cluster holding r, R or f, or a long option
 * abbreviated to any unique prefix (`--r`, `--rec`, `--f`), wherever it sits among the arguments (rm permutes them).
 */
export function hasForcedFlag(args: string[]): boolean {
  for (const raw of args) {
    const a = raw.replace(/["']/g, "");
    if (a === "--") return false;
    if (/^-[a-zA-Z]*[rRf]/.test(a) && !a.startsWith("--")) return true;
    const long = /^--([a-z]+)(?:=.*)?$/.exec(a)?.[1];
    if (long && ("recursive".startsWith(long) || "force".startsWith(long))) return true;
  }
  return false;
}

export function legacyRmTargets(args: string[]): string[] {
  const targets: string[] = [];
  let afterDashes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a) continue;
    if (/^\d*>>?$/.test(a)) { i++; continue; }
    if (/^\d*>>?\S/.test(a)) continue;
    const bare = a.replace(/["']/g, "");
    if (!afterDashes && bare === "--") { afterDashes = true; continue; }
    if (!afterDashes && bare.startsWith("-")) continue;
    targets.push(a.replace(/^(["']?)\$\{?(?:TMPDIR|TMP)\}?(?=\/|["']?$)/, (m, q: string) => (q === "'" ? m : `${q}/tmp`)));
  }
  return targets;
}
