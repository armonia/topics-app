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
function hasForcedFlag(args: string[]): boolean {
  for (const raw of args) {
    const a = raw.replace(/["']/g, "");
    if (a === "--") return false;
    if (/^-[a-zA-Z]*[rRf]/.test(a) && !a.startsWith("--")) return true;
    const long = /^--([a-z]+)(?:=.*)?$/.exec(a)?.[1];
    if (long && ("recursive".startsWith(long) || "force".startsWith(long))) return true;
  }
  return false;
}

function legacyRmTargets(args: string[]): string[] {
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

export const REASON_ROOT = "rm sulla radice o sulla home";
export const REASON_FORCED = "rm ricorsivo o forzato";

/** True when the absolute path `abs` sits inside (or is) `dir`. */
export function insideDir(abs: string, dir: string): boolean {
  const rel = relative(resolve(dir), abs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/*
 * THE GUARD THE PARSER REPLACED, KEPT AS A FLOOR. Text patterns on each
 * `;&|`-segment, as main had them before RT-12. The parser reads the shell far
 * better, but a reader can always miss a form (a launcher it does not know, code
 * in `[[ … ]]`, an interpreter's `-e`), and every miss would let through
 * something this floor stopped. So a command this floor refuses passes only
 * when `provenSafe` shows, in the strict sense below, that it is safe.
 */
const LEGACY_RM_ROOT = /\brm\s+.*(\s|^)(\/|~|\$HOME)(\s|$)/;
const LEGACY_TEMP_ROOT = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/[^\s]+$/;

function legacyTargetAllowed(target: string, scope?: TurnScope): boolean {
  if (target.includes("..")) return false;
  const abs = isAbsolute(target) ? resolve(target) : scope?.cwd ? resolve(scope.cwd, target) : null;
  if (abs === null) return false;
  if (LEGACY_TEMP_ROOT.test(abs)) return true;
  if (scope?.tempDir && insideDir(abs, scope.tempDir)) return true;
  return scope?.createdPaths?.has(abs) ?? false;
}

function legacySegmentReason(segment: string, scope?: TurnScope): string | null {
  const root = LEGACY_RM_ROOT.test(segment);
  const start = segment.search(/\brm\b/);
  const args = start < 0 ? [] : segment.slice(start).split(/\s+/).slice(1);
  const targets = legacyRmTargets(args).map((t) => t.replace(/^["']|["']$/g, ""));
  // A flag with no target removes nothing (`echo rm -rf`), so only a flag beside a target counts.
  const forced = targets.length > 0 && hasForcedFlag(args);
  if (!forced && !root) return null;
  if (targets.length > 0 && targets.every((t) => legacyTargetAllowed(t, scope))) return null;
  return root ? REASON_ROOT : REASON_FORCED;
}

export function legacyRmRefusal(command: string, scope?: TurnScope): string | null {
  for (const segment of command.split(/[;&|\n]+/)) {
    const reason = legacySegmentReason(segment, scope);
    if (reason) return reason;
  }
  return null;
}
