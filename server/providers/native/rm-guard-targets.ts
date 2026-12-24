/**
 * Which paths the rm guard lets a turn remove: the target as written and the
 * real one behind it, judged against the temp folders and what the turn owns.
 */

import { basename, dirname, isAbsolute, join, resolve } from "path";
import { existsSync, realpathSync } from "fs";
import type { Word, WordPart } from "unbash";
import { homedir } from "os";
import type { TurnScope } from "./permissions";
import { buildOutputInWorktree, insideDir, underErasableFolder } from "./rm-guard-allow";

const TEMP_ROOT = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)\/.+$/;

/**
 * The real path `rm` acts on: symlinks in the parent folders followed, and the
 * last component followed too when the target ends in `/` or `/.` (that is how
 * `rm -r link/` empties the folder the link points to). The part that does not
 * exist yet is appended as written. Null when the filesystem refuses to answer.
 */
function realTarget(abs: string, followLast: boolean): string | null {
  let head = abs;
  const tail: string[] = [];
  if (!followLast && abs !== "/") { tail.push(basename(abs)); head = dirname(abs); }
  while (head !== "/" && !existsSync(head)) { tail.unshift(basename(head)); head = dirname(head); }
  try {
    return join(realpathSync(head), ...tail);
  } catch {
    return null;
  }
}

/** A trailing `/` or `/.` makes rm act on what the last component points to. */
function followsLast(target: string): boolean {
  return /\/\.?$/.test(target);
}

function absoluteTarget(target: string, cwd: string | null): string | null {
  if (isAbsolute(target)) return resolve(target);
  return cwd ? resolve(cwd, target) : null;
}

function owned(path: string, scope?: TurnScope, includeCreated = true): boolean {
  if (TEMP_ROOT.test(path)) return true;
  if (includeCreated && (buildOutputInWorktree(path, scope?.worktreeRoot) || underErasableFolder(path, scope?.deletableFolders))) return true;
  if (scope?.tempDir) {
    if (insideDir(path, scope.tempDir)) return true;
    // The real folder counts only while it is still a temp folder (macOS: /var -> /private/var).
    const realTemp = realTarget(resolve(scope.tempDir), true);
    if (realTemp && TEMP_ROOT.test(realTemp) && insideDir(path, realTemp)) return true;
  }
  if (!includeCreated) return false;
  for (const created of scope?.createdPaths ?? []) {
    if (created === path || realTarget(created, false) === path) return true;
  }
  return false;
}

/**
 * True when `target` is something this turn is allowed to remove: a path
 * under the generic `/tmp`-style roots, under THIS turn's own temp folder, or
 * a path this turn itself created (tracked in `scope.createdPaths`).
 *
 * A relative target is resolved against the shell's cwd at that point of the
 * command (the bash call's own cwd, moved by any `cd` before it). Both the
 * written path and the real one (symlinks followed) must qualify: a link in
 * /tmp that points at a project does not make the project a temp folder.
 */
export function targetAllowed(target: string, cwd: string | null, scope?: TurnScope): boolean {
  if (target.split("/").includes("..")) return false;
  const abs = absoluteTarget(target, cwd);
  if (abs === null) return false;
  const real = realTarget(abs, followsLast(target));
  return real !== null && owned(abs, scope) && owned(real, scope);
}

export type GlobTarget = { dir: string; prefix: string };

/**
 * An unquoted glob that only widens the LAST component past a literal prefix
 * (`/tmp/build-*`, `/tmp/mywork/*`): every match is `<dir>/<prefix>…`, so the
 * prefix is what is judged. Anything else (a glob in a folder, a bare `*`, a dot prefix that can
 * match `..`, braces, extglobs, `~`) is not one.
 */
export function globTarget(word: Word): GlobTarget | null {
  const parts: WordPart[] = word.parts ?? [{ type: "Literal", value: word.value, text: word.text }];
  if (!parts.every((p) => p.type === "Literal")) return null;
  const value = parts.map((p) => (p as { value: string }).value).join("");
  if (value.includes("~") || value.endsWith("/")) return null;
  const slash = value.lastIndexOf("/");
  const dir = slash < 0 ? "." : value.slice(0, slash) || "/";
  const last = value.slice(slash + 1);
  const glob = last.search(/[*?[]/);
  // An empty prefix (`/tmp/mywork/*`) leaves the folder itself to be judged: `/tmp/*` is not a temp folder.
  if (/[*?[]/.test(dir) || glob < 0) return null;
  const prefix = last.slice(0, glob);
  return prefix.startsWith(".") ? null : { dir, prefix };
}

/** A glob target passes when its literal prefix sits under a temp root or the turn folder, symlinks followed. */
export function globAllowed(glob: GlobTarget, cwd: string | null, scope?: TurnScope): boolean {
  if (glob.dir.split("/").includes("..")) return false;
  const dir = absoluteTarget(glob.dir, cwd);
  if (dir === null) return false;
  const realDir = realTarget(dir, true);
  if (realDir === null) return false;
  return owned(join(dir, glob.prefix), scope, false) && owned(join(realDir, glob.prefix), scope, false);
}

export function isRootOrHome(target: string, cwd: string | null): boolean {
  const abs = absoluteTarget(target, cwd);
  if (abs === null) return false;
  const home = resolve(process.env.HOME ?? homedir());
  return [abs, realTarget(abs, followsLast(target))].some((p) => p === "/" || p === home);
}
